import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type AdapterState, type GatewayAdapter, type InboundEvent, type OutboundMessage, splitMessage } from '@daemon/contract'
import { toInboundEvent } from './map.ts'

export { toInboundEvent } from './map.ts'

/** GitHub's comment body limit, with room to spare. */
const COMMENT_LIMIT = 60_000
const MAX_BODY = 5 * 1024 * 1024

export class GitHubError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(`github ${status}: ${message}`)
    this.status = status
  }

  get isAuthFailure(): boolean {
    return this.status === 401
  }
}

export interface GitHubAdapterOptions {
  /** A token that may read the bot user and comment on the watched repositories. */
  readonly token: () => string
  /** The webhook secret GitHub signs each delivery with. */
  readonly webhookSecret: () => string
  /** Loopback port the owner's tunnel forwards to (0 picks one, for tests). */
  readonly port: number
  readonly apiBase?: string
}

/**
 * GitHub through webhooks. The kernel listens on loopback for deliveries the
 * owner's tunnel forwards; each must carry a valid `X-Hub-Signature-256` for the webhook secret,
 * else it is refused with 401 and never stored. Replies are issue comments through the REST API.
 * GitHub has no buttons: a question lists its options as words, and a comment whose first line
 * names one answers it. At start the token is checked (`GET /user`, which also gives the bot's
 * login for mentions): a bad token stops the adapter.
 */
export class GitHubAdapter implements GatewayAdapter {
  readonly platform = 'github'
  private readonly options: GitHubAdapterOptions
  private readonly apiBase: string
  private server: Server | null = null
  private state: AdapterState | null = null
  private listening: (port: number) => void = () => {}
  /** The port deliveries go to, once listening. */
  readonly ready: Promise<number>

  constructor(options: GitHubAdapterOptions) {
    this.options = options
    this.apiBase = options.apiBase ?? 'https://api.github.com'
    this.ready = new Promise((resolve) => { this.listening = resolve })
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<void> {
    this.state = state
    const bot = { login: (await this.api<{ login: string }>('GET', '/user', undefined, signal)).login }
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_BODY) chunks.push(chunk)
      })
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        if (req.method !== 'POST' || size > MAX_BODY || !this.signed(body, String(req.headers['x-hub-signature-256'] ?? ''))) {
          res.writeHead(401).end()
          return
        }
        try {
          const event = toInboundEvent(String(req.headers['x-github-event'] ?? ''), String(req.headers['x-github-delivery'] ?? ''), JSON.parse(body.toString('utf8')) as Record<string, unknown>, bot,
            (repo, issue, firstLine) => this.pendingOptions(repo, issue).find(o => o.label.toLowerCase() === firstLine || o.id === firstLine)?.id ?? null)
          // Stored before GitHub hears 2xx: a delivery the kernel did not store is redelivered.
          if (event) sink(event)
          res.writeHead(202).end()
        } catch {
          res.writeHead(400).end()
        }
      })
    })
    await new Promise<void>(resolve => this.server!.listen(this.options.port, '127.0.0.1', resolve))
    this.listening((this.server.address() as AddressInfo).port)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    await new Promise<void>(resolve => this.server!.close(() => resolve()))
  }

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ platformMessageId: string }> {
    const issue = message.platformThreadId
    if (!issue) throw new Error('a GitHub reply needs an issue number')
    const words = message.buttons.length > 0 ? `\n\nReply with one of: ${message.buttons.map(b => `\`${b.label}\``).join(' / ')}` : ''
    const files = message.attachments.map(a => `\n\n<details><summary>${a.name}</summary>\n\n\`\`\`\n${readFileSync(a.path, 'utf8').slice(0, 20_000)}\n\`\`\`\n</details>`).join('')
    let first: string | undefined
    const parts = splitMessage(`${message.text}${words}${files}`, COMMENT_LIMIT)
    for (const part of parts) {
      const posted = await this.api<{ id: number }>('POST', `/repos/${message.platformChatId}/issues/${issue}/comments`, { body: part }, signal)
      first ??= String(posted.id)
    }
    if (message.buttons.length > 0) this.state?.set(`options:${message.platformChatId}#${issue}`, JSON.stringify(message.buttons.map(b => ({ id: b.id, label: b.label }))))
    return { platformMessageId: first! }
  }

  private pendingOptions(repo: string, issue: number): Array<{ id: string, label: string }> {
    const value = this.state?.get(`options:${repo}#${issue}`)
    return value ? JSON.parse(value) as Array<{ id: string, label: string }> : []
  }

  private signed(body: Buffer, header: string): boolean {
    let secret: string
    try {
      secret = this.options.webhookSecret()
    } catch {
      return false
    }
    const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`)
    const given = Buffer.from(header)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private async api<T>(method: string, path: string, body: unknown, signal: AbortSignal): Promise<T> {
    let token: string
    try {
      token = this.options.token()
    } catch (error) {
      throw new GitHubError(401, error instanceof Error ? error.message : 'token is not set')
    }
    let response: Response
    try {
      response = await fetch(`${this.apiBase}${path}`, {
        method, signal,
        headers: { 'authorization': `Bearer ${token}`, 'accept': 'application/vnd.github+json', 'user-agent': 'daemon', ...body === undefined ? {} : { 'content-type': 'application/json' } },
        ...body === undefined ? {} : { body: JSON.stringify(body) },
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw new GitHubError(0, `network error during ${method} ${path.split('/').slice(0, 3).join('/')}`)
    }
    if (!response.ok) throw new GitHubError(response.status, (await response.json().catch(() => ({})) as { message?: string }).message ?? 'request failed')
    return await response.json() as T
  }
}

import { randomUUID } from 'node:crypto'
import { type IncomingMessage, type Server, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { zstdDecompressSync } from 'node:zlib'
import type { MethodName, MethodParams, MethodResult, Role } from '@daemon/contract'
import { SendQueue } from '@daemon/core'
import type { GrantSource } from './grant.ts'

/**
 * The host model broker. A hands-world child's model route points
 * here with its leg's placeholder token. The broker knows which leg a placeholder belongs to, asks
 * the kernel to admit the request against the Ticket's budget, swaps in the real grant, forwards
 * the SSE stream unchanged, and records the usage from its last event. A placeholder it does not
 * know gets nothing; the real grant never leaves this process. While the kernel is away a request is
 * refused with a retryable 503 and usage waits to be recorded: nothing here may reject, since an
 * unhandled rejection ends the whole dsh host.
 */

export const CODEX_UPSTREAM = 'https://chatgpt.com/backend-api'

/** The two kernel calls the broker makes. */
export interface BrokerKernel {
  call<M extends Extract<MethodName, 'budget.admit' | 'budget.record' | 'broker.upstream'>>(method: M, params: MethodParams<M>): Promise<MethodResult<M>>
}

export interface LegRoute {
  /** The id in the child's broker URL; a Ticket's id, or a replay run's. */
  readonly ticketId: string
  readonly role: Role
  /** False for a replay run: admitted and metered against its role's budget, with no Ticket. */
  readonly billTicket?: boolean
}

/** The first step's output guess; the kernel calibrates later steps from the Ticket's own usage. */
const OUTPUT_ESTIMATE = 1024
const MAX_BODY_BYTES = 32 * 1024 * 1024

/** Where the host's browser service listens; null while it is not running. */
export type BrowserEndpoint = () => { readonly port: number, readonly token: string } | null

/** MCP headers a worker's browser request keeps. Its placeholder token stops here. */
const BROWSER_HEADERS = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']

export class ModelBroker {
  private readonly kernel: BrokerKernel
  private readonly grant: GrantSource
  private readonly upstream: string
  private readonly fetch: typeof fetch
  private readonly browser: BrowserEndpoint
  private readonly legs = new Map<string, LegRoute>()
  private readonly open = new Map<string, number>()
  private readonly usage: SendQueue<MethodParams<'budget.record'>>
  private server: Server | null = null
  private base = ''

  constructor(deps: { kernel: BrokerKernel, grant: GrantSource, upstream?: string, fetch?: typeof fetch, browser?: BrowserEndpoint }) {
    this.kernel = deps.kernel
    this.grant = deps.grant
    this.upstream = deps.upstream ?? CODEX_UPSTREAM
    this.fetch = deps.fetch ?? fetch
    this.browser = deps.browser ?? (() => null)
    this.usage = new SendQueue(async (record) => { await this.kernel.call('budget.record', record) })
  }

  /** `port` 0 is any free port; a Linux brain passes the fixed one its egress rule allows. */
  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'daemon_broker', message: 'broker error' } }))
      else res.destroy()
    }))
    await new Promise<void>((resolve, reject) => this.server!.once('error', reject).listen(port, '127.0.0.1', resolve))
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this.base
  }

  /** The `baseURL` a leg's child gets. The path carries no secret; the placeholder is the credential. */
  urlFor(ticketId: string): string {
    return `${this.base}/t/${ticketId}`
  }

  register(placeholder: string, route: LegRoute): void {
    this.legs.set(placeholder, route)
  }

  unregister(placeholder: string): void {
    this.legs.delete(placeholder)
  }

  /** Model requests of this Ticket in flight (admission through the end of the stream): the watchdog's second signal. */
  streamsOpen(ticketId: string): number {
    return this.open.get(ticketId) ?? 0
  }

  async stop(): Promise<void> {
    this.legs.clear()
    this.usage.stop()
    if (!this.server) return
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server!.close(() => resolve()))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (status: number, message: string) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'daemon_broker', message } }))
    }
    const match = /^\/t\/([^/]+)\/codex\/responses$/.exec(req.url ?? '')
    const placeholder = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
    const route = placeholder === undefined ? undefined : this.legs.get(placeholder)
    const browser = /^\/t\/([^/]+)\/browser\/mcp$/.exec(req.url ?? '')
    if (browser) {
      if (!route || route.ticketId !== browser[1]) return fail(401, 'unknown or ended leg token')
      return this.forwardBrowser(req, res, route, fail)
    }
    if (req.method !== 'POST' || !match) return fail(404, 'unknown broker path')
    if (!route || route.ticketId !== match[1]) return fail(401, 'unknown or ended leg token')
    this.open.set(route.ticketId, this.streamsOpen(route.ticketId) + 1)
    try {
      await this.forward(req, res, route, fail)
    } finally {
      const left = this.streamsOpen(route.ticketId) - 1
      if (left > 0) this.open.set(route.ticketId, left)
      else this.open.delete(route.ticketId)
    }
  }

  /**
   * A worker's browser tools. The hands world can reach only this port, so its MCP traffic comes through
   * here; the service learns which Ticket is calling from this header, never from the worker.
   */
  private forwardBrowser(req: IncomingMessage, res: ServerResponse, route: LegRoute, fail: (status: number, message: string) => void): void {
    const endpoint = this.browser()
    if (endpoint === null) return fail(503, 'the browser service is not running')
    const headers: Record<string, string> = { 'authorization': `Bearer ${endpoint.token}`, 'x-daemon-caller': `worker:${route.ticketId}` }
    for (const name of BROWSER_HEADERS) {
      const value = req.headers[name]
      if (typeof value === 'string') headers[name] = value
    }
    const upstream = httpRequest({ host: '127.0.0.1', port: endpoint.port, path: '/mcp', method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(res)
    })
    upstream.on('error', () => {
      if (res.headersSent) res.destroy()
      else fail(502, 'the browser service is not reachable')
    })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  }

  /** Reported on a refused sign-in (401, 403) and on the first answer after one: the `grant` self-watch reads it. */
  private noteUpstream(status: number): void {
    const refused = status === 401 || status === 403
    if (refused === this.grantRefused) return
    this.grantRefused = refused
    void this.kernel.call('broker.upstream', { status }).catch(() => {})
  }

  private grantRefused = false

  private async forward(req: IncomingMessage, res: ServerResponse, route: LegRoute, fail: (status: number, message: string) => void): Promise<void> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_BYTES) return fail(413, 'request too large')
      chunks.push(chunk as Buffer)
    }
    const raw = Buffer.concat(chunks)
    let model: string
    let estimateInput: number
    try {
      const json = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw
      model = String((JSON.parse(json.toString('utf8')) as { model?: unknown }).model ?? '')
      // ~4 bytes per token over the whole request: conservative, since cached input costs less.
      estimateInput = Math.ceil(json.length / 4)
    } catch {
      return fail(400, 'request body is not JSON')
    }

    // A budget refusal is not retryable (402), so the worker's step ends at once.
    let admission: MethodResult<'budget.admit'>
    try {
      admission = await this.kernel.call('budget.admit', {
        ...route.billTicket === false ? {} : { ticketId: route.ticketId }, role: route.role, model, estimate: { input: estimateInput, cached: 0, output: OUTPUT_ESTIMATE },
      })
    } catch (error) {
      return fail(503, `the kernel is not reachable to admit the request, retry shortly: ${(error as Error).message}`)
    }
    if (!admission.ok) return fail(402, `budget: ${admission.message}`)

    let grant
    try {
      grant = await this.grant()
    } catch (error) {
      return fail(503, `no model grant: ${(error as Error).message}`)
    }
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || ['host', 'connection', 'content-length', 'authorization', 'chatgpt-account-id'].includes(name)) continue
      headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
    headers.set('authorization', `Bearer ${grant.token}`)
    headers.set('chatgpt-account-id', grant.accountId)

    const requestId = (req.headers['x-client-request-id'] as string | undefined) ?? randomUUID()
    let upstream: Response
    try {
      upstream = await this.fetch(`${this.upstream}/codex/responses`, { method: 'POST', headers, body: raw })
    } catch (error) {
      return fail(502, `upstream unreachable: ${(error as Error).message}`)
    }
    this.noteUpstream(upstream.status)
    const limits = rateLimits(upstream.headers)
    const passHeaders: Record<string, string> = {}
    upstream.headers.forEach((value, name) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(name)) passHeaders[name] = value
    })
    res.writeHead(upstream.status, passHeaders)
    if (!upstream.body) return void res.end()

    const usage = new UsageScanner()
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      usage.push(chunk)
      res.write(chunk)
    }
    res.end()
    const found = usage.result()
    if (found) {
      this.usage.push({
        requestId: `broker:${requestId}:${randomUUID().slice(0, 8)}`, ...route.billTicket === false ? {} : { ticketId: route.ticketId }, role: route.role, model,
        input: found.input, cached: found.cached, output: found.output, source: 'broker', estimatedInput: estimateInput,
        ...limits === null ? {} : { limits },
      })
    }
  }
}

/**
 * The provider's rate-limit reading on a response: `x-codex-primary-used-percent`,
 * `-window-minutes` and `-reset-at` (unix seconds), the headers the Codex CLI parses
 * (`codex-rs/codex-api/src/rate_limits.rs`). Null when any is missing or not a number.
 */
export function rateLimits(headers: Headers): { primaryPct: number, windowMinutes: number, resetAt: number } | null {
  const pct = Number(headers.get('x-codex-primary-used-percent'))
  const window = Number(headers.get('x-codex-primary-window-minutes'))
  const reset = Number(headers.get('x-codex-primary-reset-at'))
  if (!['used-percent', 'window-minutes', 'reset-at'].every(h => headers.has(`x-codex-primary-${h}`))) return null
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null
  if (!Number.isInteger(window) || window <= 0 || !Number.isInteger(reset) || reset < 0) return null
  return { primaryPct: pct, windowMinutes: window, resetAt: reset }
}

/** Finds the usage on the stream's terminal event (`response.completed` / `response.incomplete`). */
export class UsageScanner {
  private buffer = ''
  private found: { input: number, cached: number, output: number } | null = null
  private readonly decoder = new TextDecoder()

  push(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    let end = this.buffer.indexOf('\n\n')
    while (end >= 0) {
      this.scan(this.buffer.slice(0, end))
      this.buffer = this.buffer.slice(end + 2)
      end = this.buffer.indexOf('\n\n')
    }
  }

  result(): { input: number, cached: number, output: number } | null {
    if (this.buffer.trim()) this.scan(this.buffer)
    this.buffer = ''
    return this.found
  }

  private scan(event: string): void {
    for (const line of event.split('\n')) {
      if (!line.startsWith('data:')) continue
      try {
        const data = JSON.parse(line.slice(5).trim()) as { type?: string, response?: { usage?: { input_tokens?: number, output_tokens?: number, input_tokens_details?: { cached_tokens?: number } } } }
        const u = data.response?.usage
        if ((data.type === 'response.completed' || data.type === 'response.incomplete') && u) {
          this.found = { input: u.input_tokens ?? 0, cached: u.input_tokens_details?.cached_tokens ?? 0, output: u.output_tokens ?? 0 }
        }
      } catch {
        // Not JSON (a comment or a keep-alive); the stream itself is passed through untouched.
      }
    }
  }
}

import { createHmac } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export const TOKEN = 'ghp_test_token'
export const SECRET = 'webhook-test-secret'
export const BOT_LOGIN = 'daemon-bot'

/** A loopback stand-in for the GitHub REST API: `GET /user` and issue comments. */
export class FakeGitHub {
  readonly comments: Array<{ repo: string, issue: string, body: string }> = []
  /** The next N comment posts fail with 502. */
  failPosts = 0
  revoked = false
  private server: Server | null = null
  private nextId = 100

  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => {
        const send = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
        if (this.revoked || req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: 'Bad credentials' })
        if (req.method === 'GET' && req.url === '/user') return send(200, { login: BOT_LOGIN })
        const m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(req.url ?? '')
        if (req.method === 'POST' && m) {
          if (this.failPosts > 0) {
            this.failPosts--
            return send(502, { message: 'bad gateway' })
          }
          this.comments.push({ repo: m[1]!, issue: m[2]!, body: (JSON.parse(body) as { body: string }).body })
          return send(201, { id: this.nextId++ })
        }
        send(404, { message: 'Not Found' })
      })
    })
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    await new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()))
  }
}

let deliveries = 0

/** Posts one signed webhook delivery to the adapter, as GitHub would. Returns the HTTP status. */
export async function deliver(port: number, event: string, payload: unknown, options: { delivery?: string, secret?: string } = {}): Promise<number> {
  const body = JSON.stringify(payload)
  const signature = `sha256=${createHmac('sha256', options.secret ?? SECRET).update(body).digest('hex')}`
  const response = await fetch(`http://127.0.0.1:${port}/github`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': options.delivery ?? `d-${++deliveries}`, 'x-hub-signature-256': signature },
  })
  return response.status
}

/** An `issue_comment` payload on issue 7 of `deepseek/harness`. */
export function comment(login: string, body: string, options: { id?: number, type?: string } = {}): Record<string, unknown> {
  return {
    action: 'created', repository: { full_name: 'deepseek/harness' },
    issue: { number: 7, title: 'Flaky test on Windows', user: { login: 'someone' } },
    comment: { id: options.id ?? ++deliveries, body, user: { login, type: options.type ?? 'User' } },
  }
}

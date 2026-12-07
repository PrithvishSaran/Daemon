import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type WebSocket, WebSocketServer } from 'ws'
import type { SlackFrame } from '../src/map.ts'

export const BOT_TOKEN = 'xoxb-test-bot'
export const APP_TOKEN = 'xapp-test-app'
export const BOT_USER = 'U0BOT'

/**
 * A loopback stand-in for Slack: the Web API routes the adapter calls and a Socket Mode WebSocket
 * that `apps.connections.open` points at. Tests push frames with `push` and read what was posted
 * and acknowledged.
 */
export class FakeSlack {
  readonly calls: Array<{ method: string, auth: string, body: Record<string, unknown> }> = []
  readonly acks: string[] = []
  readonly uploads: Array<{ path: string, bytes: number }> = []
  /** The next N `chat.postMessage` calls fail with HTTP 500. */
  failPosts = 0
  /** Every call answers `invalid_auth` (a revoked token). */
  revoked = false
  private http: Server | null = null
  private wss: WebSocketServer | null = null
  private sockets = new Set<WebSocket>()
  private ts = 1000
  private connections = 0

  get posts(): Array<Record<string, unknown>> {
    return this.calls.filter(c => c.method === 'chat.postMessage' && !c.body.failed).map(c => c.body)
  }

  get opened(): number {
    return this.connections
  }

  /** Sockets connected now. */
  get connected(): number {
    return this.sockets.size
  }

  async listen(): Promise<string> {
    this.http = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => {
        const path = req.url ?? '/'
        if (path.startsWith('/upload/')) {
          this.uploads.push({ path, bytes: Buffer.byteLength(body) })
          res.writeHead(200).end('OK')
          return
        }
        const method = path.replace(/^\/api\//, '')
        const parsed = body ? JSON.parse(body) as Record<string, unknown> : {}
        const auth = String(req.headers.authorization ?? '')
        const [status, answer] = this.answer(method, auth, parsed)
        this.calls.push({ method, auth, body: status === 200 ? parsed : { ...parsed, failed: true } })
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
      })
    })
    this.wss = new WebSocketServer({ noServer: true })
    this.http.on('upgrade', (req, socket, head) => {
      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.connections++
        this.sockets.add(ws)
        ws.on('message', (data) => {
          const frame = JSON.parse(String(data)) as { envelope_id?: string }
          if (frame.envelope_id) this.acks.push(frame.envelope_id)
        })
        ws.on('close', () => this.sockets.delete(ws))
        ws.send(JSON.stringify({ type: 'hello', num_connections: 1 }))
      })
    })
    await new Promise<void>(resolve => this.http!.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${this.port}/api`
  }

  /** Sends one Socket Mode frame to every connected socket. */
  push(frame: SlackFrame | Record<string, unknown>): void {
    for (const s of this.sockets) s.send(JSON.stringify(frame))
  }

  /** Slack's own socket refresh. */
  disconnect(): void {
    this.push({ type: 'disconnect', reason: 'refresh_requested' })
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate()
    this.wss?.close()
    await new Promise<void>(resolve => (this.http ? this.http.close(() => resolve()) : resolve()))
  }

  private get port(): number {
    return (this.http!.address() as AddressInfo).port
  }

  private answer(method: string, auth: string, body: Record<string, unknown>): [number, Record<string, unknown>] {
    if (this.revoked) return [200, { ok: false, error: 'invalid_auth' }]
    if (method === 'apps.connections.open') {
      return auth === `Bearer ${APP_TOKEN}` ? [200, { ok: true, url: `ws://127.0.0.1:${this.port}/link` }] : [200, { ok: false, error: 'not_allowed_token_type' }]
    }
    if (auth !== `Bearer ${BOT_TOKEN}`) return [200, { ok: false, error: 'invalid_auth' }]
    switch (method) {
      case 'auth.test': return [200, { ok: true, user_id: BOT_USER, bot_id: 'B0BOT' }]
      case 'chat.postMessage':
        if (this.failPosts > 0) {
          this.failPosts--
          return [500, { ok: false, error: 'internal_error' }]
        }
        return [200, { ok: true, ts: `${this.ts++}.000100`, channel: body.channel }]
      case 'files.getUploadURLExternal': return [200, { ok: true, upload_url: `http://127.0.0.1:${this.port}/upload/${String(body.filename)}`, file_id: 'F123' }]
      case 'files.completeUploadExternal': return [200, { ok: true, files: [{ id: 'F123' }] }]
      default: return [200, { ok: false, error: 'unknown_method' }]
    }
  }
}

let envelopes = 0

/** An `events_api` frame for a message. */
export function messageFrame(event: { user: string, text: string, channel?: string, channel_type?: string, ts?: string, thread_ts?: string, attachments?: unknown[] }): SlackFrame & { envelope_id: string } {
  const ts = event.ts ?? `${1_700_000_000 + ++envelopes}.000200`
  return {
    type: 'events_api', envelope_id: `env-${++envelopes}`,
    payload: { type: 'event_callback', event_id: `Ev${envelopes}`, event: { type: 'message', channel: event.channel ?? 'D0OWNER', channel_type: event.channel_type ?? 'im', ...event, ts } },
  }
}

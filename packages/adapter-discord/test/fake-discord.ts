import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type WebSocket, WebSocketServer } from 'ws'
import type { DcMessage } from '../src/map.ts'

export const TEST_TOKEN = 'discord-test-token'
export const BOT_ID = '900'

interface Received { op: number, d: Record<string, unknown> | number | null }

/**
 * A loopback stand-in for Discord: a Gateway WebSocket (Hello, Identify/Resume, heartbeats,
 * dispatch) and the few REST routes the adapter uses. Tests drive it from outside.
 */
export class FakeDiscord {
  readonly received: Received[] = []
  readonly rest: Array<{ method: string, path: string, body: unknown }> = []
  /** Channel history for catch-up: GET /channels/:id/messages?after=. */
  readonly history = new Map<string, DcMessage[]>()
  heartbeatIntervalMs = 100
  ackHeartbeats = true
  /** Close code sent right after Identify (e.g. 4004, 4014). */
  closeOnIdentify: number | null = null
  private http: Server | null = null
  private wss: WebSocketServer | null = null
  private sockets = new Set<WebSocket>()
  private seq = 0
  private sessionCount = 0
  private nextMessageId = 5000

  get identifies(): number {
    return this.received.filter(r => r.op === 2).length
  }

  get resumes(): Received[] {
    return this.received.filter(r => r.op === 6)
  }

  get sentMessages(): Array<Record<string, unknown>> {
    return this.rest.filter(r => r.method === 'POST' && /\/messages$/.test(r.path)).map(r => r.body as Record<string, unknown>)
  }

  async listen(): Promise<{ apiBase: string, gatewayUrl: string }> {
    this.http = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => void parseBody(Buffer.concat(chunks), req.headers['content-type'] ?? '').then((body) => {
        const [status, payload] = this.handleRest(req.method ?? 'GET', req.url ?? '', req.headers.authorization, body)
        res.writeHead(status, { 'content-type': 'application/json' }).end(payload === undefined ? '' : JSON.stringify(payload))
      }))
    })
    this.wss = new WebSocketServer({ server: this.http })
    this.wss.on('connection', socket => this.onSocket(socket))
    await new Promise<void>(resolve => this.http!.listen(0, '127.0.0.1', resolve))
    const port = (this.http.address() as AddressInfo).port
    return { apiBase: `http://127.0.0.1:${port}/api/v10`, gatewayUrl: `ws://127.0.0.1:${port}/gateway` }
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate()
    this.wss?.close()
    this.http?.closeAllConnections()
    await new Promise<void>(resolve => this.http ? this.http.close(() => resolve()) : resolve())
  }

  /** Sends a dispatch event to every connected client. */
  dispatch(type: string, data: unknown): void {
    this.seq++
    for (const s of this.sockets) s.send(JSON.stringify({ op: 0, t: type, s: this.seq, d: data }))
  }

  /** Server-side close, e.g. 1001 to drop the connection or a 4xxx code. */
  drop(code = 1001): void {
    for (const s of this.sockets) s.close(code)
  }

  /** Discord asks the client to reconnect (op 7). */
  requestReconnect(): void {
    for (const s of this.sockets) s.send(JSON.stringify({ op: 7, d: null, s: null, t: null }))
  }

  private onSocket(socket: WebSocket): void {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: this.heartbeatIntervalMs }, s: null, t: null }))
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as Received
      this.received.push(message)
      if (message.op === 1 && this.ackHeartbeats) socket.send(JSON.stringify({ op: 11, d: null, s: null, t: null }))
      if (message.op === 2) {
        const d = message.d as { token?: string }
        if (d.token !== TEST_TOKEN) return void socket.close(4004)
        if (this.closeOnIdentify) return void socket.close(this.closeOnIdentify)
        this.sessionCount++
        this.seq++
        socket.send(JSON.stringify({ op: 0, t: 'READY', s: this.seq, d: { user: { id: BOT_ID, username: 'daemon' }, session_id: `s${this.sessionCount}`, resume_gateway_url: `ws://127.0.0.1:${(this.http!.address() as AddressInfo).port}/resume` } }))
      }
      if (message.op === 6) {
        this.seq++
        socket.send(JSON.stringify({ op: 0, t: 'RESUMED', s: this.seq, d: {} }))
      }
    })
  }

  private handleRest(method: string, url: string, auth: string | undefined, body: unknown): [number, unknown] {
    if (auth !== `Bot ${TEST_TOKEN}`) return [401, { message: '401: Unauthorized', code: 0 }]
    const path = url.replace(/^\/api\/v10/, '')
    this.rest.push({ method, path, body })
    if (method === 'GET' && path === '/gateway/bot') return [200, { url: `ws://127.0.0.1:${(this.http!.address() as AddressInfo).port}/gateway` }]
    const history = /^\/channels\/([^/?]+)\/messages\?after=(\d+)/.exec(path)
    if (method === 'GET' && history) {
      const after = BigInt(history[2]!)
      return [200, (this.history.get(history[1]!) ?? []).filter(m => BigInt(m.id) > after).toReversed()]
    }
    if (method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(path)) return [200, { id: String(this.nextMessageId++) }]
    if (method === 'POST' && /^\/interactions\//.test(path)) return [204, undefined]
    return [404, { message: 'Not Found' }]
  }
}

/** JSON, or Discord's upload form: `payload_json` merged with `files: [{ name, text }]`. */
async function parseBody(body: Buffer, contentType: string): Promise<unknown> {
  if (body.length === 0) return undefined
  if (!contentType.startsWith('multipart/')) return JSON.parse(body.toString('utf8'))
  const form = await new Response(body, { headers: { 'content-type': contentType } }).formData()
  const files: Array<{ name: string, text: string }> = []
  for (const [key, value] of form.entries()) {
    if (key.startsWith('files[') && typeof value !== 'string') files.push({ name: value.name, text: await value.text() })
  }
  return { ...JSON.parse(String(form.get('payload_json'))) as Record<string, unknown>, files }
}

let messageId = 100
export function dcMessage(fromId: string, content: string, extra: Partial<DcMessage> = {}): DcMessage {
  return { id: String(messageId++), channel_id: `dm-${fromId}`, author: { id: fromId, username: `user${fromId}` }, content, ...extra }
}

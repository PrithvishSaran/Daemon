import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TgUpdate } from '../src/map.ts'

export const TEST_TOKEN = '123456:TEST-TOKEN'
export const BOT = { id: 999, username: 'daemon_bot' }

/** A loopback stand-in for api.telegram.org: queued updates, recorded calls, a switchable token. */
export class FakeTelegram {
  readonly updates: TgUpdate[] = []
  readonly calls: Array<{ method: string, params: Record<string, unknown> }> = []
  tokenRevoked = false
  private server: Server | null = null
  private nextMessageId = 1000

  get sent(): Array<Record<string, unknown>> {
    return this.calls.filter(c => c.method === 'sendMessage').map(c => c.params)
  }

  get documents(): Array<Record<string, unknown>> {
    return this.calls.filter(c => c.method === 'sendDocument').map(c => c.params)
  }

  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => void parseBody(Buffer.concat(chunks), req.headers['content-type'] ?? '')
        .then(params => this.handle(req.url ?? '', params))
        .then(([status, payload]) => {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
        }))
    })
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`
  }

  close(): Promise<void> {
    this.server?.closeAllConnections()
    return new Promise(resolve => this.server ? this.server.close(() => resolve()) : resolve())
  }

  private async handle(url: string, params: Record<string, unknown>): Promise<[number, unknown]> {
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(url)
    if (!match || match[1] !== TEST_TOKEN || this.tokenRevoked) return [401, { ok: false, error_code: 401, description: 'Unauthorized' }]
    const method = match[2]!
    this.calls.push({ method, params })
    switch (method) {
      case 'getMe':
        return [200, { ok: true, result: { ...BOT, is_bot: true, first_name: 'daemon' } }]
      case 'getUpdates': {
        const offset = Number(params.offset ?? 0)
        let pending = this.updates.filter(u => u.update_id >= offset)
        if (pending.length === 0) {
          await new Promise(resolve => setTimeout(resolve, 50))
          pending = this.updates.filter(u => u.update_id >= offset)
        }
        return [200, { ok: true, result: pending }]
      }
      case 'sendMessage':
      case 'sendDocument':
        return [200, { ok: true, result: { message_id: this.nextMessageId++ } }]
      case 'answerCallbackQuery':
        return [200, { ok: true, result: true }]
      default:
        return [404, { ok: false, error_code: 404, description: 'Not Found' }]
    }
  }
}

/** JSON, or multipart (a file upload): JSON-looking fields are parsed, files become `{ name, text }`. */
async function parseBody(body: Buffer, contentType: string): Promise<Record<string, unknown>> {
  if (body.length === 0) return {}
  if (!contentType.startsWith('multipart/')) return JSON.parse(body.toString('utf8')) as Record<string, unknown>
  const form = await new Response(body, { headers: { 'content-type': contentType } }).formData()
  const params: Record<string, unknown> = {}
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') params[key] = /^[[{]/.test(value) ? JSON.parse(value) : value
    else params[key] = { name: value.name, text: await value.text() }
  }
  return params
}

let updateId = 1
export function dmUpdate(fromId: number, text: string, extra: Record<string, unknown> = {}): TgUpdate {
  return {
    update_id: updateId++,
    message: {
      message_id: updateId * 10,
      from: { id: fromId, is_bot: false, first_name: `user${fromId}` },
      chat: { id: fromId, type: 'private' },
      text,
      ...extra,
    },
  }
}

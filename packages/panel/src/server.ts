import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type DaemonPaths, type MethodName, type MethodParams, type MethodResult, PlatformChangeSchema } from '@daemon/contract'
import { KernelClient, KernelError } from '@daemon/core'
import { PAGE } from './page.ts'

/**
 * Panel v0: a loopback HTTP server for the owner. The page itself carries no data;
 * every `/api/*` call needs the panel token (`<OS_HOME>/panel/token`) as a bearer, and the Host
 * header must name this loopback port (no DNS rebinding). Data comes from the kernel's `panel.*`
 * RPC, so the panel holds no state; it writes only through the kernel (the kill switch, and chat
 * platform changes, whose secrets go in and are never sent back out).
 */

export interface RunningPanel {
  readonly url: string
  /** The URL to open: the token rides in the fragment, which browsers never send. */
  readonly openUrl: string
  close(): Promise<void>
}

export function panelToken(paths: DaemonPaths): string {
  const dir = join(paths.osHome, 'panel')
  const file = join(dir, 'token')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  mkdirSync(dir, { recursive: true })
  const token = randomBytes(24).toString('hex')
  writeFileSync(file, token, { flag: 'wx' })
  return token
}

export async function startPanel(options: { paths: DaemonPaths, port?: number }): Promise<RunningPanel> {
  const token = Buffer.from(panelToken(options.paths))
  // One connection per request: a kernel restart then costs one failed request, never a hung one.
  const call = async <M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> => {
    const client = await KernelClient.connectTo(options.paths, 2000)
    try {
      return await client.call(method, params)
    } finally {
      client.close()
    }
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(error => send(res, 503, { error: `The kernel is not reachable: ${error instanceof Error ? error.message : String(error)}` }))
  })

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const port = (server.address() as AddressInfo).port
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return send(res, 421, { error: 'wrong host' })
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
      })
      return res.end(PAGE)
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' })
    const bearer = Buffer.from(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')
    if (bearer.length !== token.length || !timingSafeEqual(bearer, token)) return send(res, 401, { error: 'open the panel with the link the panel printed (it carries the token)' })

    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await call('panel.state', {}))
    if (req.method === 'GET' && url.pathname === '/api/trace') {
      const query = (url.searchParams.get('q') ?? '').trim().slice(0, 200)
      if (!query) return send(res, 400, { error: 'type a Ticket, message or Person to search' })
      return send(res, 200, await call('panel.trace', { query }))
    }
    if (req.method === 'POST' && url.pathname === '/api/pause') {
      const body = await readBody(req)
      if (typeof body?.paused !== 'boolean') return send(res, 400, { error: 'expected {"paused": true|false}' })
      return send(res, 200, await call('panel.pause', { paused: body.paused }))
    }
    if (req.method === 'GET' && url.pathname === '/api/platforms') return send(res, 200, await call('gateway.platforms', {}))
    if (req.method === 'POST' && url.pathname === '/api/platforms') {
      const change = PlatformChangeSchema.safeParse(await readBody(req))
      if (!change.success) return send(res, 400, { error: 'expected {"platform", "enabled"?, "settings"?, "secrets"?}' })
      try {
        return send(res, 200, await call('gateway.platformApply', { change: change.data, actor: 'owner:panel' }))
      } catch (error) {
        // A refusal is the kernel's reason, worded for the owner; anything else is the 503 below.
        if (!(error instanceof KernelError)) throw error
        return send(res, 400, { error: error.message.slice(error.code.length + 2) })
      }
    }
    // The owner's chat: 409 when gateway.yaml has web chat off.
    if (req.method === 'GET' && url.pathname === '/api/chat') {
      try {
        return send(res, 200, await call('web.history', { limit: 60 }))
      } catch {
        return send(res, 409, { error: 'web chat is off' })
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readBody(req)
      const id = typeof body?.id === 'string' ? body.id : ''
      const text = typeof body?.text === 'string' ? body.text : undefined
      const button = typeof body?.button === 'string' ? body.button : undefined
      const reaction = typeof body?.reaction === 'string' ? body.reaction : undefined
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || (text === undefined && button === undefined && reaction === undefined)) return send(res, 400, { error: 'expected {"id", "text", "button" or "reaction"}' })
      try {
        return send(res, 200, await call('web.post', { id, ...text === undefined ? {} : { text: text.slice(0, 8000) }, ...button === undefined ? {} : { button }, ...reaction === undefined ? {} : { reaction } }))
      } catch (error) {
        return send(res, 409, { error: error instanceof Error ? error.message : 'web chat is off' })
      }
    }
    return send(res, 404, { error: 'not found' })
  }

  await new Promise<void>(resolve => server.listen(options.port ?? 0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return {
    url,
    openUrl: `${url}#${token.toString()}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > 16_384) return null
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

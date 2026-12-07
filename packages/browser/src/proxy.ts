import { lookup } from 'node:dns/promises'
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http'
import { type AddressInfo, type Socket, connect, isIP } from 'node:net'
import { type Decision, type Reach, decide } from './reach.ts'

/**
 * One forward proxy per browser session, on its own loopback port, so the port is the session's
 * identity. Names are resolved here and the connection goes to the address that was checked, which
 * closes DNS rebinding.
 */

export interface FilterProxy {
  readonly port: number
  close(): Promise<void>
}

export interface ProxyRules {
  readonly reach: Reach
  readonly blockedPorts: () => readonly number[]
  readonly onBlocked?: (host: string, port: number, reason: string) => void
}

type Resolved = { readonly ok: true, readonly ip: string } | Extract<Decision, { ok: false }>

async function resolve(rules: ProxyRules, rawHost: string, port: number): Promise<Resolved> {
  const host = rawHost.replace(/^\[|\]$/g, '')
  let addresses: string[]
  try {
    addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map(entry => entry.address)
  } catch {
    return { ok: false, reason: `${host} could not be resolved` }
  }
  let refusal = `${host} has no address`
  for (const ip of addresses) {
    const decision = decide(rules.reach, { host, ip, port }, rules.blockedPorts())
    if (decision.ok) return { ok: true, ip }
    refusal = decision.reason
  }
  rules.onBlocked?.(host, port, refusal)
  return { ok: false, reason: refusal }
}

/** Splits `host:port`, keeping an IPv6 literal's brackets out of the port. */
export function parseAuthority(authority: string): { host: string, port: number } | null {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(authority)
  if (!match) return null
  const port = Number(match[2])
  return port > 0 && port < 65536 ? { host: match[1]!, port } : null
}

const HOP_HEADERS = new Set(['proxy-authorization', 'proxy-connection', 'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

export async function startProxy(rules: ProxyRules): Promise<FilterProxy> {
  const sockets = new Set<Socket>()
  const track = (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }

  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      res.writeHead(400).end('expected an absolute URL')
      return
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end('only http is forwarded here')
      return
    }
    const port = Number(url.port || 80)
    const target = await resolve(rules, url.hostname, port)
    if (!target.ok) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(`Blocked by daemon: ${target.reason}`)
      return
    }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !HOP_HEADERS.has(name)))
    const upstream = httpRequest({ host: target.ip, port, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  }

  const tunnel = async (req: IncomingMessage, client: Socket, head: Buffer) => {
    track(client)
    client.on('error', () => client.destroy())
    const authority = parseAuthority(req.url ?? '')
    if (authority === null) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    const target = await resolve(rules, authority.host, authority.port)
    if (!target.ok) {
      client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by daemon: ${target.reason}`)
      return
    }
    const upstream = connect({ host: target.ip, port: authority.port })
    track(upstream)
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.on('error', () => client.destroy())
    client.once('close', () => upstream.destroy())
  }

  const server = createServer((req, res) => void forward(req, res).catch(() => res.destroy()))
  server.on('connect', (req, client, head) => void tunnel(req, client as Socket, head).catch(() => client.destroy()))
  await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done))

  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
    },
  }
}

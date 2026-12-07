import { createHash } from 'node:crypto'
import { type IncomingMessage, type Server, createServer, request as httpRequest } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import type { Tickets } from '../tickets/tickets.ts'
import type { Bearers } from './bearers.ts'
import type { WatchBearers } from './watch-bearers.ts'

/**
 * The kernel's egress proxy: the only way out for hands-world workers once the per-SID
 * firewall rule exists (until then it is advisory). Each request carries the leg's
 * bearer as proxy credentials and is checked against that Ticket's Mandate allowlist. A `CONNECT`
 * tunnel can only be judged by host; plain HTTP is limited to GET and HEAD. Every request, allowed
 * or not, is logged.
 */

const READ_METHODS = new Set(['GET', 'HEAD'])

/** `host` (ports 443 and 80) or `host:port` (that port only); a host also covers its subdomains. */
export function allowed(allow: readonly string[], host: string, port: number): boolean {
  const h = host.toLowerCase()
  return allow.some((entry) => {
    const [name, entryPort] = entry.toLowerCase().split(/:(?=\d+$)/)
    const portOk = entryPort === undefined ? port === 443 || port === 80 : Number(entryPort) === port
    return portOk && (h === name || h.endsWith(`.${name}`))
  })
}

interface Decision {
  readonly ticketId: string | null
  readonly ok: boolean
  readonly status: number
  readonly reason: string
}

export class EgressProxy {
  private readonly db: DatabaseSync
  private readonly bearers: Bearers
  private readonly tickets: Tickets
  private readonly now: () => Date
  private readonly watchBearers: WatchBearers | null

  constructor(db: DatabaseSync, bearers: Bearers, tickets: Tickets, now: () => Date, watchBearers: WatchBearers | null = null) {
    this.db = db
    this.bearers = bearers
    this.tickets = tickets
    this.now = now
    this.watchBearers = watchBearers
  }

  /** `port` 0 is any free port; a Linux brain passes the fixed one its egress rule allows. */
  async start(port = 0): Promise<{ server: Server, url: string }> {
    const server = createServer((req, res) => this.forward(req, res))
    server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.tunnel(req, socket, head))
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
  }

  private decide(req: IncomingMessage, method: string, host: string, port: number): Decision {
    const basic = /^Basic (.+)$/.exec(req.headers['proxy-authorization'] ?? '')?.[1]
    const [, secret] = basic === undefined ? [] : Buffer.from(basic, 'base64').toString('utf8').split(/:(.*)/s)
    const owner = secret ? this.ownerOf(secret) : null
    if (!owner) return { ticketId: null, ok: false, status: 407, reason: 'no valid leg bearer' }
    if (method !== 'CONNECT' && !READ_METHODS.has(method)) return { ticketId: owner.ticketId, ok: false, status: 403, reason: `${owner.who}method ${method} is not allowed` }
    if (!allowed(owner.allow, host, port)) return { ticketId: owner.ticketId, ok: false, status: 403, reason: `${owner.who}${host}:${port} is not on the ${owner.who ? 'allowlist' : "Mandate's allowlist"}` }
    return { ticketId: owner.ticketId, ok: true, status: 200, reason: `${owner.who}allowed` }
  }

  /** A leg's bearer reaches its Mandate's allowlist; a watch run's, the hosts its job named. */
  private ownerOf(secret: string): { ticketId: string | null, allow: readonly string[], who: string } | null {
    const leg = this.bearers.resolve(secret)
    if (leg) return { ticketId: leg.ticketId, allow: this.tickets.view(leg.ticketId).mandate.egressAllow, who: '' }
    const watch = this.watchBearers?.resolve(secret)
    return watch ? { ticketId: null, allow: watch.allow, who: `watch ${watch.watchId}: ` } : null
  }

  private tunnel(req: IncomingMessage, client: Duplex, head: Buffer): void {
    const [host = '', portText = '443'] = (req.url ?? '').split(/:(?=\d+$)/)
    const port = Number(portText)
    const decision = this.decide(req, 'CONNECT', host, port)
    client.on('error', () => {})
    if (!decision.ok) {
      this.log(decision, 'CONNECT', host, port, null, 0, 0)
      client.end(`HTTP/1.1 ${decision.status} ${decision.status === 407 ? 'Proxy Authentication Required' : 'Forbidden'}\r\n${decision.status === 407 ? 'Proxy-Authenticate: Basic realm="daemon"\r\n' : ''}Content-Length: 0\r\n\r\n`)
      return
    }
    let up = head.length
    let down = 0
    const upstream = net.connect(port, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      client.on('data', (chunk: Buffer) => { up += chunk.length })
      upstream.on('data', (chunk: Buffer) => { down += chunk.length })
      client.pipe(upstream)
      upstream.pipe(client)
    })
    let logged = false
    const finish = () => {
      if (logged) return
      logged = true
      this.log(decision, 'CONNECT', host, port, null, up, down)
      client.destroy()
      upstream.destroy()
    }
    upstream.on('error', finish)
    upstream.on('close', finish)
    client.on('close', finish)
  }

  private forward(req: IncomingMessage, res: import('node:http').ServerResponse): void {
    let target: URL
    try {
      target = new URL(req.url ?? '')
    } catch {
      res.writeHead(400).end()
      return
    }
    const port = Number(target.port || 80)
    const decision = this.decide(req, req.method ?? 'GET', target.hostname, port)
    const pathHash = createHash('sha256').update(target.pathname + target.search).digest('hex').slice(0, 16)
    if (!decision.ok) {
      this.log(decision, req.method ?? '?', target.hostname, port, pathHash, 0, 0)
      res.writeHead(decision.status, decision.status === 407 ? { 'proxy-authenticate': 'Basic realm="daemon"' } : {}).end()
      return
    }
    const headers = { ...req.headers }
    delete headers['proxy-authorization']
    delete headers['proxy-connection']
    let down = 0
    const upstream = httpRequest({ host: target.hostname, port, path: target.pathname + target.search, method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.on('data', (chunk: Buffer) => { down += chunk.length })
      reply.pipe(res)
      reply.on('end', () => this.log(decision, req.method ?? 'GET', target.hostname, port, pathHash, 0, down))
    })
    upstream.on('error', () => {
      this.log({ ...decision, reason: 'upstream error' }, req.method ?? 'GET', target.hostname, port, pathHash, 0, 0)
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  }

  private log(decision: Decision, method: string, host: string, port: number, pathHash: string | null, up: number, down: number): void {
    this.db.prepare(`
      INSERT INTO egress_log (at, ticket_id, method, host, port, path_hash, bytes_up, bytes_down, allowed, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(this.now().toISOString(), decision.ticketId, method, host.slice(0, 255), port, pathHash, up, down, decision.ok ? 1 : 0, decision.reason)
  }
}

import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { batonTools } from '@daemon/hands-baton'
import { afterEach, describe, expect, it } from 'vitest'
import { allowed } from '../src/hands/proxy.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function read<T>(paths: DaemonPaths, sql: string, ...params: Array<string | number>): T[] {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/** A kernel with one owner Ticket whose Mandate allows exactly `allow`. */
async function bootWithTicket(allow: string[]) {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel: RunningKernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  cleanups.push(() => kernel.stop())
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  const { policy } = await client.call('policy.current', {})
  await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, egressAllow: allow } }, author: 'test', reason: 'egress allowlist' })

  adapter.receive({ from: 'eli', text: 'Please update the lockfile in my side project.' })
  await eventually(() => read(paths, "SELECT 1 FROM triggers WHERE gate_result = 'explicit'").length === 1)
  const triggerId = read<{ trigger_id: string }>(paths, 'SELECT trigger_id FROM triggers')[0]!.trigger_id
  const { ticketId } = await client.call('tickets.create', {
    triggerId, class: 'quick', title: 'Update the lockfile', scope: 'Run the package manager and commit the new lockfile.', criteria: [{ text: 'Lockfile updated' }],
  })
  const { bearer } = await client.call('hands.mint', { ticketId, leg: 1 })
  const endpoints = await client.call('hands.endpoints', {})
  return { paths, kernel, client, ticketId, triggerId, bearer, endpoints }
}

describe('egress allowlist matching', () => {
  it('a host covers its subdomains on 443/80; host:port pins one port', () => {
    expect(allowed(['github.com'], 'github.com', 443)).toBe(true)
    expect(allowed(['github.com'], 'codeload.github.com', 443)).toBe(true)
    expect(allowed(['github.com'], 'evilgithub.com', 443)).toBe(false)
    expect(allowed(['github.com'], 'github.com', 22)).toBe(false)
    expect(allowed(['127.0.0.1:8123'], '127.0.0.1', 8123)).toBe(true)
    expect(allowed(['127.0.0.1:8123'], '127.0.0.1', 443)).toBe(false)
  })
})

describe('baton RPC (by schema)', () => {
  it('a leg reads its baton, appends progress and hands off through the tools; nothing malformed is stored', async () => {
    const { paths, kernel, client, ticketId, triggerId, bearer, endpoints } = await bootWithTicket([])
    await client.call('tickets.message', { triggerId, ticketId, text: 'Use pnpm, not npm.' })
    const tools = Object.fromEntries(batonTools({ url: endpoints.batonUrl, bearer: `x.y.${bearer}` }).map(t => [t.name, t]))
    const exec = { signal: new AbortController().signal }

    const view = await tools.baton_read!.execute({}, exec) as { scope: string, inbox: Array<{ noteId: string, text: string }>, criteria: unknown[] }
    expect(view.scope).toBe('Run the package manager and commit the new lockfile.')
    expect(view.inbox.map(n => n.text)).toEqual(['Use pnpm, not npm.'])
    await tools.baton_progress_append!.execute({ text: 'Ran pnpm install; lockfile changed in 3 places.' }, exec)
    await tools.baton_handoff!.execute({ status: 'done', summary: 'Lockfile updated and committed.', evidence: ['pnpm install: exit 0'], inboxSeen: [view.inbox[0]!.noteId] }, exec)
    expect(kernel.baton.handoffOf(ticketId, 1)).toMatchObject({ status: 'done', inboxSeen: [view.inbox[0]!.noteId], unreadable: [] })

    // No field sets `passes` or touches the contract; bad shapes are refused and logged, not stored.
    await expect(tools.baton_handoff!.execute({ status: 'done', summary: 'x', passes: true }, exec)).rejects.toThrow(/refused/)
    await expect(tools.baton_handoff!.execute({ status: 'passed', summary: 'x' }, exec)).rejects.toThrow(/refused/)
    await expect(tools.baton_progress_append!.execute({ text: 'x'.repeat(4001) }, exec)).rejects.toThrow(/refused/)
    expect(kernel.baton.handoffOf(ticketId, 1)?.summary).toBe('Lockfile updated and committed.')
    expect(read(paths, 'SELECT COUNT(*) AS n FROM baton_progress')).toEqual([{ n: 1 }])
    expect(read(paths, "SELECT COUNT(*) AS n FROM ledger WHERE kind = 'baton.refused'")).toEqual([{ n: 3 }])

    const huge = await fetch(`${endpoints.batonUrl}/progress`, { method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: 'x'.repeat(70_000) })
    expect(huge.status).toBe(413)
  })

  it('a note that reopens a delivered Ticket gets its own result; a second end of the same leg sends nothing', async () => {
    const { paths, client, ticketId, triggerId, bearer, endpoints } = await bootWithTicket([])
    const exec = { signal: new AbortController().signal }
    const results = () => read<{ text: string }>(paths, "SELECT text FROM outbox_items WHERE purpose = 'result' AND ticket_id = ? ORDER BY seq", ticketId).map(r => r.text)

    const first = Object.fromEntries(batonTools({ url: endpoints.batonUrl, bearer: `x.y.${bearer}` }).map(t => [t.name, t]))
    await first.baton_handoff!.execute({ status: 'done', summary: 'Lockfile updated.' }, exec)
    const { legId: leg1 } = await client.call('legs.start', { ticketId, sessionId: 'leg-1' })
    await client.call('legs.end', { legId: leg1, ended: 'idle', rounds: 1 })
    expect(await client.call('legs.end', { legId: leg1, ended: 'idle', rounds: 1 })).toMatchObject({ status: 'crashed' })
    expect(results()).toHaveLength(1)

    await client.call('tickets.message', { triggerId, ticketId, text: 'Also bump the patch version.' })
    const { bearer: second } = await client.call('hands.mint', { ticketId, leg: 2 })
    const tools = Object.fromEntries(batonTools({ url: endpoints.batonUrl, bearer: `x.y.${second}` }).map(t => [t.name, t]))
    await tools.baton_handoff!.execute({ status: 'done', summary: 'Patch version bumped.' }, exec)
    const { legId: leg2 } = await client.call('legs.start', { ticketId, sessionId: 'leg-2' })
    await client.call('legs.end', { legId: leg2, ended: 'idle', rounds: 1 })
    expect(results()).toHaveLength(2)
    expect(results()[1]).toContain('Patch version bumped.')
  })

  it('a result that quotes the dev server it tested is delivered, naming the port instead of linking it', async () => {
    const { paths, client, ticketId, bearer, endpoints } = await bootWithTicket([])
    const tools = Object.fromEntries(batonTools({ url: endpoints.batonUrl, bearer: `x.y.${bearer}` }).map(t => [t.name, t]))
    await tools.baton_handoff!.execute({ status: 'done', summary: 'Checked http://127.0.0.1:5173/login in the browser; the form works.' }, { signal: new AbortController().signal })
    const { legId } = await client.call('legs.start', { ticketId, sessionId: 'leg-1' })
    await client.call('legs.end', { legId, ended: 'idle', rounds: 1 })
    const [result] = read<{ text: string }>(paths, "SELECT text FROM outbox_items WHERE purpose = 'result' AND ticket_id = ?", ticketId)
    expect(result?.text).toContain('Checked local-port-5173 in the browser')
    expect(result?.text).not.toContain('127.0.0.1')
  })

  it('a bearer reaches only its own Ticket, and nothing once revoked or once the Ticket ends', async () => {
    const { client, ticketId, triggerId, bearer, endpoints } = await bootWithTicket([])
    const post = (token: string) => fetch(`${endpoints.batonUrl}/read`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    expect((await post(bearer)).status).toBe(200)
    expect((await post('not-a-bearer')).status).toBe(401)
    const { bearer: second } = await client.call('hands.mint', { ticketId, leg: 2 })
    expect(await client.call('hands.revoke', { ticketId, leg: 1 })).toEqual({ revoked: 1 })
    expect((await post(bearer)).status).toBe(401)
    expect((await post(second)).status).toBe(200)
    await client.call('tickets.stop', { triggerId, ticketId, reason: 'done here' })
    expect((await post(second)).status).toBe(401)
  })
})

describe('egress proxy (proxy side)', () => {
  it('allowlisted reads pass, writes and other hosts are refused, unauthenticated requests get 407, and every request is logged', async () => {
    const target = createServer((req, res) => res.end(`${req.method} ${req.url}`))
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => target.close(() => resolve())))
    const echo = net.createServer(socket => socket.pipe(socket))
    await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => echo.close(() => resolve())))
    const httpPort = (target.address() as AddressInfo).port
    const tcpPort = (echo.address() as AddressInfo).port

    const { paths, ticketId, bearer, endpoints } = await bootWithTicket([`127.0.0.1:${httpPort}`, `127.0.0.1:${tcpPort}`])
    const proxy = new URL(endpoints.proxyUrl)
    const auth = { 'proxy-authorization': `Basic ${Buffer.from(`${ticketId}:${bearer}`).toString('base64')}` }

    const viaProxy = (method: string, url: string, headers: Record<string, string> = auth) => new Promise<{ status: number, body: string }>((resolve, reject) => {
      const req = request({ host: proxy.hostname, port: proxy.port, method, path: url, headers }, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => { body += c.toString() })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })
    const connect = (hostPort: string) => new Promise<{ status: number, echoed?: string }>((resolve, reject) => {
      const req = request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: hostPort, headers: auth })
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) return resolve({ status: res.statusCode ?? 0 })
        socket.once('data', (data: Buffer) => {
          socket.destroy()
          resolve({ status: 200, echoed: data.toString() })
        })
        socket.write('ping through the tunnel')
      })
      req.on('response', res => resolve({ status: res.statusCode ?? 0 }))
      req.on('error', reject)
      req.end()
    })

    expect(await viaProxy('GET', `http://127.0.0.1:${httpPort}/pkg/left-pad`)).toEqual({ status: 200, body: 'GET /pkg/left-pad' })
    expect((await viaProxy('POST', `http://127.0.0.1:${httpPort}/repo.git/git-receive-pack`)).status).toBe(403)
    expect((await viaProxy('GET', `http://127.0.0.1:${tcpPort + 1}/`)).status).toBe(403)
    expect((await viaProxy('GET', `http://127.0.0.1:${httpPort}/`, {})).status).toBe(407)
    expect(await connect(`127.0.0.1:${tcpPort}`)).toEqual({ status: 200, echoed: 'ping through the tunnel' })
    expect((await connect('example.com:443')).status).toBe(403)

    await eventually(() => read(paths, 'SELECT 1 FROM egress_log').length === 6)
    const log = read<{ method: string, allowed: number, reason: string, ticket_id: string | null }>(paths, 'SELECT method, allowed, reason, ticket_id FROM egress_log ORDER BY seq')
    // A tunnel is logged when it closes, so rows are compared without their order.
    expect(log.map(r => `${r.method} ${r.allowed}`).sort()).toEqual(['CONNECT 0', 'CONNECT 1', 'GET 0', 'GET 0', 'GET 1', 'POST 0'])
    expect(log.find(r => r.ticket_id === null)).toMatchObject({ method: 'GET', reason: 'no valid leg bearer' })
  })
})

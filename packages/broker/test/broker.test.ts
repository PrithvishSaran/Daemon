import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { FakeAdapter } from '@daemon/adapter-fake'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { startKernel } from '@daemon/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { ModelBroker, UsageScanner } from '../src/broker.ts'
import { accountIdOf } from '../src/jwt.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (account: string, sig: string) => `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })}.${sig}`
const REAL = jwt('acct-real', 'real-signature')
const sse = (type: string, rest: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`

async function boot(budgetPct?: number, hold?: Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-broker-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const paths = resolvePaths({ DAEMON_HOME: dir })
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const now = () => new Date(2026, 10, 9, 10, 0)
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50, now })
  let live: typeof kernel | null = kernel
  cleanups.push(() => live?.stop())
  const stopKernel = async () => {
    await live!.stop()
    live = null
    await client.call('health', {}).catch(() => {})
  }
  const startKernelAgain = async () => {
    live = await startKernel({ paths, adapters: [], tickMs: 50, now })
    return live
  }
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  await client.call('quota.recordScales', { scales: [{ day: '2026-11-05', model: null, scale: 0.5, credits: 200, primaryPct: 100 }] })
  adapter.receive({ from: 'eli', text: 'Please fix the flaky test in the parser.' })
  const read = (sql: string) => {
    const db = openReadOnly(paths.dbPath)
    try { return db.prepare(sql).all() } finally { db.close() }
  }
  await until(() => read("SELECT 1 FROM triggers WHERE gate_result = 'explicit'").length === 1)
  const triggerId = String(read('SELECT trigger_id FROM triggers')[0]!.trigger_id)
  const { ticketId } = await client.call('tickets.create', {
    triggerId, class: 'quick', title: 'Fix the flaky test', scope: 'Find and fix the flaky parser test.', criteria: [{ text: 'Test passes 20 times' }],
    ...budgetPct === undefined ? {} : { budgetPct },
  })

  const seen: Array<{ auth: string | undefined, account: string | undefined, encoding: string | undefined }> = []
  const upstream = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, account: req.headers['chatgpt-account-id'] as string, encoding: req.headers['content-encoding'] })
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse('response.created', { response: { id: 'r1' } }))
      res.write(sse('response.output_text.delta', { delta: 'ok' }))
      void (hold ?? Promise.resolve()).then(() => res.end(sse('response.completed', { response: { id: 'r1', status: 'completed', usage: { input_tokens: 40_000, input_tokens_details: { cached_tokens: 30_000 }, output_tokens: 500 } } })))
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))

  const broker = new ModelBroker({ kernel: client, grant: async () => ({ token: REAL, accountId: 'acct-real' }), upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` })
  await broker.start()
  cleanups.push(() => broker.stop())
  return { kernel, broker, ticketId, seen, read, stopKernel, startKernelAgain }
}

const PLACEHOLDER = jwt('daemon-leg', 'leg-bearer')

function post(url: string, token: string, body = { model: 'gpt-6.1-terra', input: [{ role: 'user', content: 'fix it' }], stream: true }) {
  return fetch(`${url}/codex/responses`, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${token}`, 'chatgpt-account-id': 'daemon-leg', 'content-encoding': 'zstd', 'content-type': 'application/json' },
    body: zstdCompressSync(Buffer.from(JSON.stringify(body))),
  })
}

describe('model broker', () => {
  it('swaps the leg placeholder for the real grant, passes the stream through and meters it to the Ticket', async () => {
    const { kernel, broker, ticketId, seen } = await boot()
    broker.register(PLACEHOLDER, { ticketId, role: 'worker' })
    const response = await post(broker.urlFor(ticketId), PLACEHOLDER)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('response.completed')
    expect(seen).toEqual([{ auth: `Bearer ${REAL}`, account: 'acct-real', encoding: 'zstd' }])
    await until(() => kernel.budget.ticketSpent(ticketId).requests === 1)
    expect(kernel.budget.ticketSpent(ticketId)).toMatchObject({ input: 40_000, cached: 30_000, output: 500 })
    expect(kernel.budget.daySpent().byRole.worker!.pct).toBeGreaterThan(0)
  })

  it('counts a Ticket\'s open model streams until the stream ends (the watchdog\'s second signal)', async () => {
    let release = () => {}
    const { broker, ticketId } = await boot(undefined, new Promise<void>((resolve) => { release = resolve }))
    broker.register(PLACEHOLDER, { ticketId, role: 'worker' })
    expect(broker.streamsOpen(ticketId)).toBe(0)
    const response = await post(broker.urlFor(ticketId), PLACEHOLDER)
    expect(broker.streamsOpen(ticketId)).toBe(1)
    release()
    await response.text()
    await until(() => broker.streamsOpen(ticketId) === 0)
  })

  it('an unknown, unregistered or other-Ticket placeholder gets nothing and never reaches upstream', async () => {
    const { broker, ticketId, seen } = await boot()
    expect((await post(broker.urlFor(ticketId), PLACEHOLDER)).status).toBe(401)
    broker.register(PLACEHOLDER, { ticketId, role: 'worker' })
    expect((await post(broker.urlFor('0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'), PLACEHOLDER)).status).toBe(401)
    broker.unregister(PLACEHOLDER)
    expect((await post(broker.urlFor(ticketId), PLACEHOLDER)).status).toBe(401)
    expect(seen).toEqual([])
  })

  it('a model call while the kernel is down gets a retryable 503 and nothing is thrown in the host', async () => {
    const { broker, ticketId, seen, stopKernel } = await boot()
    broker.register(PLACEHOLDER, { ticketId, role: 'worker' })
    await stopKernel()
    const response = await post(broker.urlFor(ticketId), PLACEHOLDER)
    expect(response.status).toBe(503)
    expect(await response.text()).toMatch(/kernel/)
    expect(seen).toEqual([])
    expect(broker.streamsOpen(ticketId)).toBe(0)
  })

  it('usage of a stream that ends while the kernel is down is recorded once it is back', async () => {
    let release = () => {}
    const { broker, ticketId, stopKernel, startKernelAgain } = await boot(undefined, new Promise<void>((resolve) => { release = resolve }))
    broker.register(PLACEHOLDER, { ticketId, role: 'worker' })
    const response = await post(broker.urlFor(ticketId), PLACEHOLDER)
    await stopKernel()
    release()
    expect(await response.text()).toContain('response.completed')
    await new Promise(resolve => setTimeout(resolve, 300))
    const next = await startKernelAgain()
    await until(() => next.budget.ticketSpent(ticketId).requests === 1, 8000)
    expect(next.budget.ticketSpent(ticketId)).toMatchObject({ input: 40_000, cached: 30_000, output: 500 })
  }, 15_000)

  it('a Ticket at its budget is refused with a non-retryable 402 before any upstream call', async () => {
    const { kernel, broker, ticketId, seen } = await boot(0.01)
    broker.register(PLACEHOLDER, { ticketId, role: 'worker' })
    const big = { model: 'gpt-6.1-terra', input: [{ role: 'user', content: 'x'.repeat(400_000) }], stream: true }
    const response = await post(broker.urlFor(ticketId), PLACEHOLDER, big)
    expect(response.status).toBe(402)
    expect(await response.text()).toMatch(/budget/)
    expect(seen).toEqual([])
    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'parked', reason: 'budget-pct' })
  })
})

describe('a worker\'s browser route', () => {
  async function rig() {
    const seen: Array<{ url?: string, headers: Record<string, unknown>, body: string }> = []
    const service = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' }).end('{"jsonrpc":"2.0","id":1,"result":{}}')
    })
    await new Promise<void>(done => service.listen(0, '127.0.0.1', done))
    cleanups.push(() => new Promise<void>(done => service.close(() => done())))
    const port = (service.address() as AddressInfo).port
    const broker = new ModelBroker({
      kernel: { call: async () => { throw new Error('the browser route does not meter') } },
      grant: async () => { throw new Error('the browser route never touches the grant') },
      browser: () => ({ port, token: 'service-token' }),
    })
    await broker.start()
    cleanups.push(() => broker.stop())
    broker.register('leg-placeholder', { ticketId: 'ticket-1', role: 'worker' })
    const post = (ticket: string, bearer: string) => fetch(`${broker.urlFor(ticket)}/browser/mcp`, {
      method: 'POST',
      headers: { 'authorization': `Bearer ${bearer}`, 'content-type': 'application/json', 'mcp-session-id': 'session-1', 'x-daemon-caller': 'owner' },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    })
    return { seen, post }
  }

  it('swaps the leg\'s placeholder for the service token and names the Ticket itself', async () => {
    const { seen, post } = await rig()
    const reply = await post('ticket-1', 'leg-placeholder')
    expect(reply.status).toBe(200)
    expect(reply.headers.get('mcp-session-id')).toBe('session-1')
    expect(seen[0]).toMatchObject({ url: '/mcp', body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
    expect(seen[0]!.headers).toMatchObject({ 'authorization': 'Bearer service-token', 'x-daemon-caller': 'worker:ticket-1', 'mcp-session-id': 'session-1' })
  })

  it('refuses an unknown token, and a leg asking for another Ticket\'s browser', async () => {
    const { seen, post } = await rig()
    expect((await post('ticket-1', 'made-up')).status).toBe(401)
    expect((await post('ticket-2', 'leg-placeholder')).status).toBe(401)
    expect(seen).toEqual([])
  })
})

describe('pieces', () => {
  it('finds usage on the terminal event across chunk boundaries', () => {
    const scanner = new UsageScanner()
    const stream = sse('response.created', {}) + sse('response.completed', { response: { usage: { input_tokens: 7, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3 } } })
    for (let i = 0; i < stream.length; i += 13) scanner.push(new TextEncoder().encode(stream.slice(i, i + 13)))
    expect(scanner.result()).toEqual({ input: 7, cached: 2, output: 3 })
  })

  it('reads the account id from a Codex JWT claim', () => {
    expect(accountIdOf(REAL)).toBe('acct-real')
    expect(accountIdOf('not.a.jwt')).toBeNull()
  })
})

/** The relay test rig: kernel, hands daemon running the stand-in agent, broker over a fake upstream, relay. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { ModelBroker } from '@daemon/broker'
import { handsPaths, newKey, resolvePaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { Children } from '@daemon/hands-daemon/children'
import { HandsServer } from '@daemon/hands-daemon/server'
import { startKernel } from '@daemon/kernel'
import { afterEach } from 'vitest'
import { Relay } from '../src/relay.ts'

export const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

export async function until(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const sse = (type: string, rest: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`

/** Kernel, hands daemon (running the stand-in agent), broker over a fake upstream, and the relay. */
export async function boot(options: { maxLegs?: number, reservedSlots?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-relay-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  const paths = resolvePaths({ DAEMON_HOME: dir })
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  let live = kernel
  cleanups.push(() => live.stop())
  const stopKernel = () => live.stop()
  const startKernelAgain = async () => {
    live = await startKernel({ paths, adapters: [], tickMs: 50 })
    return live
  }
  const restartKernel = async () => {
    await stopKernel()
    return startKernelAgain()
  }
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  await client.call('quota.recordScales', { scales: [{ day, model: null, scale: 0.5, credits: 200, primaryPct: 100 }] })

  const hands = handsPaths(paths.handsRoot)
  for (const d of [hands.homesDir, hands.ticketsDir, hands.profilesDir, join(hands.keyFile, '..')]) mkdirSync(d, { recursive: true })
  const children = new Children(hands, { command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'stand-in-agent.mjs')], cwd: join(import.meta.dirname, 'fixtures') })
  const key = newKey()
  const server = await HandsServer.listen(hands.pipeName, key, children)
  writeFileSync(hands.keyFile, key)
  cleanups.push(async () => {
    children.killAll()
    await server.close()
  })

  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse('response.completed', { response: { status: 'completed', usage: { input_tokens: 20_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 400 } } }))
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))
  const broker = new ModelBroker({ kernel: client, grant: async () => ({ token: 'real', accountId: 'acct' }), upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` })
  await broker.start()
  cleanups.push(() => broker.stop())

  const relay = new Relay({ kernel: client, hands, broker, dbPath: paths.dbPath, maxLegs: options.maxLegs ?? 2, reservedSlots: options.reservedSlots ?? 0, tickMs: 50, pollMs: 100, endpoints: await client.call('hands.endpoints', {}) })
  const read = <T>(sql: string, ...args: string[]): T[] => {
    const db = openReadOnly(paths.dbPath)
    try { return db.prepare(sql).all(...args) as T[] } finally { db.close() }
  }
  let n = 0
  const request = async (title: string, opts: { class?: 'quick' | 'task' | 'campaign', budgetPct?: number, folder?: string, folderMode?: 'direct' | 'copy', files?: string[] } = {}) => {
    const id = adapter.receive({ from: 'eli', text: `Please do this: ${title}` }, `r${++n}`)
    await until(() => read('SELECT 1 FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?', `m-${id}`).length === 1)
    const triggerId = read<{ trigger_id: string }>('SELECT t.trigger_id FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?', `m-${id}`)[0]!.trigger_id
    const { ticketId } = await client.call('tickets.create', {
      triggerId, class: opts.class ?? 'quick', title, scope: `Do exactly this and nothing else: ${title}.`, criteria: [{ text: 'It is done' }],
      ...opts.budgetPct === undefined ? {} : { budgetPct: opts.budgetPct },
      ...opts.folder === undefined ? {} : { folder: opts.folder },
      ...opts.folderMode === undefined ? {} : { folderMode: opts.folderMode },
      ...opts.files === undefined ? {} : { files: opts.files },
    })
    return { ticketId, triggerId }
  }
  const stage = (ticketId: string) => kernel.gateway.tickets.view(ticketId).stage
  return { kernel, restartKernel, stopKernel, startKernelAgain, client, relay, request, read, stage, paths, hands, adapter, children }
}

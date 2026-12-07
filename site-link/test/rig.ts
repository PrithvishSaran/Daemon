import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ModelBroker } from '@daemon/broker'
import { KernelClient } from '@daemon/core'
import { Relay } from '@daemon/relay'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { type DaemonPaths, handsPaths, newKey, resolvePaths } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { HandsServer } from '@daemon/hands-daemon/server'
import { Children } from '@daemon/hands-daemon/children'
import { Mux, challengeText, signWith } from '@daemon/link'
import { onTestFinished } from 'vitest'
import { type RunningKernel, startKernel } from '../../kernel/src/kernel.ts'
import { join as joinBrain } from '../src/commands.ts'
import { linkFiles, readSite, saveEpoch } from '../src/files.ts'
import { type Audit, SiteLink } from '../src/link.ts'

/**
 * A brain and a site on one machine, each with its own home ("built and tested on one
 * machine with two homes"). The brain is a real kernel with a link listener and a fake chat; the
 * site has a real hands daemon and a real site link.
 */

export const AUDIT_OK: Audit = { installed: true, ok: true, detail: 'pass' }

export async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function home(prefix: string): DaemonPaths {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  return resolvePaths({ DAEMON_HOME: dir })
}

export async function brain(options: { link?: boolean } = {}) {
  const paths = home('daemon-brain-')
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  if (options.link !== false) writeFileSync(paths.installYaml, 'role: brain\nbrain:\n  link: 127.0.0.1:0\n')
  const adapter = new FakeAdapter()
  // Real time that a test can jump forward (watches are due by the clock).
  let offset = 0
  const kernel: RunningKernel = await startKernel({ paths, adapters: [adapter], tickMs: 30, now: () => new Date(Date.now() + offset) })
  onTestFinished(() => kernel.stop())
  const read = <T>(sql: string, ...params: string[]): T[] => {
    const db = openReadOnly(paths.dbPath)
    try {
      return db.prepare(sql).all(...params) as T[]
    } finally {
      db.close()
    }
  }
  adapter.receive({ from: 'eli', text: 'hello' })
  await eventually(() => read('SELECT 1 FROM envelopes').length === 1)
  const command = async (name: string, args: string) => {
    const before = adapter.sent.length
    adapter.receive({ from: 'eli', text: `/${name} ${args}`.trim(), command: { name, args } })
    await eventually(() => adapter.sent.length > before)
    return adapter.sent.at(-1)!.text
  }
  const address = kernel.link === null ? '' : `http://127.0.0.1:${kernel.link.port}`
  return { paths, kernel, adapter, read, command, address, advance: (minutes: number) => { offset += minutes * 60_000 } }
}

export type Brain = Awaited<ReturnType<typeof brain>>

/** A site install: its own home and os.yaml, a running hands daemon, joined to `b` as `name`. */
export async function site(b: Brain, name = 'laptop', options: { audit?: Audit, join?: boolean, agent?: string } = {}) {
  const paths = home('daemon-site-')
  mkdirSync(paths.osHome, { recursive: true })
  const installId = `0193aaaa-0000-7000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`
  writeFileSync(paths.osYaml, `installId: ${installId}\ncreatedAt: x\nownerPersonId: null\n`)
  const hands = handsPaths(paths.handsRoot)
  for (const dir of [hands.homesDir, hands.ticketsDir, hands.profilesDir, join(hands.keyFile, '..')]) mkdirSync(dir, { recursive: true })
  const key = newKey()
  const server = await HandsServer.listen(hands.pipeName, key, new Children(hands, { command: process.execPath, args: options.agent === undefined ? [] : [options.agent], cwd: paths.dshHome }, 2))
  writeFileSync(hands.keyFile, key)
  onTestFinished(() => server.close())
  let joinLines: string[] = []
  if (options.join !== false) {
    const reply = await b.command('site', `pair as ${name}`)
    const code = /--code (\S+)/.exec(reply)![1]!
    joinLines = await joinBrain(paths, { brain: b.address, code }, async () => AUDIT_OK)
  }
  const statuses: string[] = []
  const start = async (audit: Audit = options.audit ?? AUDIT_OK) => {
    const files = linkFiles(paths)
    const { readFileSync, existsSync, renameSync } = await import('node:fs')
    const link = new SiteLink({
      install: readSite(paths), installId, key: () => readFileSync(files.key, 'utf8'),
      rotation: { next: () => (existsSync(files.nextKey) ? readFileSync(files.nextKey, 'utf8') : null), adopt: () => renameSync(files.nextKey, files.key) },
      hands: { pipeName: hands.pipeName, keyFile: hands.keyFile, root: hands.root }, platform: process.platform as 'win32',
      audit: async () => audit, libraryHash: () => null, saveEpoch: epoch => saveEpoch(paths, epoch),
      status: s => statuses.push(`${s.state}: ${s.detail}`), log: () => {}, heartbeatMs: 300, offlineAfterMs: 2000, random: () => 0,
    })
    await link.start()
    onTestFinished(() => link.stop())
    return link
  }
  return { paths, hands, installId, joinLines, statuses, start }
}

/** A hand-driven link client, for what a real site link never does. */
export async function rawClient(address: string, input: { keyPem: string, publicKey: string, deployment: string, epochSeen: number, installId: string, contract?: number, sign?: boolean }) {
  const ws = new WebSocket(`${address.replace('http:', 'ws:')}/link/connect`)
  ws.binaryType = 'arraybuffer'
  const messages: Array<Record<string, unknown>> = []
  const mux = new Mux({ send: f => ws.send(f) }, 'site', (_t, s) => s.destroy(), (m) => {
    messages.push(m)
    if (m.type === 'challenge') {
      const signature = input.sign === false ? Buffer.alloc(64).toString('base64') : signWith(input.keyPem, challengeText({ nonce: String(m.nonce), deployment: input.deployment, publicKey: input.publicKey, epochSeen: input.epochSeen }))
      mux.control({ type: 'auth', deployment: input.deployment, publicKey: input.publicKey, epochSeen: input.epochSeen, signature })
    }
    if (m.type === 'welcome') {
      mux.control({
        type: 'hello', contract: input.contract ?? 1, installId: input.installId, platform: 'win32', handsRoot: 'C:\\x\\hands',
        forwarders: { broker: 'http://127.0.0.1:10001', baton: 'http://127.0.0.1:10002', proxy: 'http://127.0.0.1:10003' }, folders: [], libraryHash: null,
        audit: { installed: true, ok: true, detail: 'pass' }, clockMs: Date.now(),
      })
    }
  })
  const closed = new Promise<void>(resolve => { ws.onclose = () => resolve() })
  ws.onmessage = (event: MessageEvent) => mux.receive(Buffer.from(event.data as ArrayBuffer))
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error('could not connect'))
  })
  return { ws, mux, messages, closed }
}

export const AGENT = join(import.meta.dirname, '..', '..', 'packages', 'relay', 'test', 'fixtures', 'stand-in-agent.mjs')
const sse = (type: string, rest: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`

/** The brain half of a deployment: broker over a fake model, and the relay with the sites pipe. */
export async function relayOn(b: Brain) {
  const client = await KernelClient.connectTo(b.paths)
  onTestFinished(() => client.close())
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  await client.call('quota.recordScales', { scales: [{ day, model: null, scale: 0.5, credits: 200, primaryPct: 100 }] })
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse('response.completed', { response: { status: 'completed', usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50 } } }))
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise<void>(resolve => upstream.close(() => resolve())))
  const broker = new ModelBroker({ kernel: client, grant: async () => ({ token: 'real', accountId: 'acct' }), upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` })
  await broker.start()
  onTestFinished(() => broker.stop())
  const relay = new Relay({
    kernel: client, hands: handsPaths(b.paths.handsRoot), broker, dbPath: b.paths.dbPath, maxLegs: 2, tickMs: 50, pollMs: 100,
    endpoints: await client.call('hands.endpoints', {}), sitesPipe: { pipeName: b.paths.sitesPipeName, keyFile: b.paths.rpcKeyFile },
  })
  await relay.start()
  onTestFinished(() => relay.stop())
  let n = 0
  const request = async (title: string, where: { machine?: string, folder?: string, folderMode?: 'direct' | 'copy' }) => {
    const id = b.adapter.receive({ from: 'eli', text: `Please do this: ${title}` }, `r${++n}`)
    await eventually(() => b.read('SELECT 1 FROM envelopes WHERE platform_message_id = ?', `m-${id}`).length === 1)
    const triggerId = b.read<{ trigger_id: string }>('SELECT t.trigger_id FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?', `m-${id}`)[0]!.trigger_id
    const { ticketId } = await client.call('tickets.create', { triggerId, class: 'quick', title, scope: `Do exactly this and nothing else: ${title}.`, criteria: [{ text: 'It is done' }], ...where })
    return ticketId
  }
  return { client, relay, request, stage: (id: string) => b.kernel.gateway.tickets.view(id).stage }
}

/** Linked on both ends: the site sent its hello and the brain recorded the link period (of `name`'s machine, when given). */
export async function bothLinked(b: Brain, link: { readonly linked: boolean }, name?: string): Promise<void> {
  const open = name === undefined
    ? () => b.read('SELECT 1 FROM site_links WHERE closed_at IS NULL').length > 0
    : () => b.read('SELECT 1 FROM site_links l JOIN sites s ON s.site_id = l.site_id WHERE l.closed_at IS NULL AND s.name = ?', name).length > 0
  await eventually(() => link.linked && open())
}

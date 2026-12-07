import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths, PanelState, PanelTrace, PlatformsView } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { type RunningKernel, startKernel } from '@daemon/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningPanel, panelToken, startPanel } from '../src/server.ts'
import { tempHome } from '../../../kernel/test/helpers.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function read<T>(paths: DaemonPaths, sql: string, ...params: string[]): T[] {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/** A raw request, so the Host header can be set (fetch forbids it). */
function call(panel: RunningPanel, path: string, init: { method?: string, token?: string | null, host?: string, body?: unknown } = {}): Promise<{ status: number, headers: Record<string, unknown>, text: string }> {
  const url = new URL(path, panel.url)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port: url.port, path: url.pathname + url.search, method: init.method ?? 'GET',
      headers: { host: init.host ?? url.host, ...init.token ? { authorization: `Bearer ${init.token}` } : {}, ...init.body ? { 'content-type': 'application/json' } : {} },
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end(init.body ? JSON.stringify(init.body) : undefined)
  })
}

/** Owner `eli`, a stranger `zed` waiting to pair, one parked Ticket; the panel on a free port. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = new Date(2026, 10, 9, 10, 0).getTime()
  const adapter = new FakeAdapter()
  const kernel: RunningKernel = await startKernel({ paths, adapters: [adapter], tickMs: 20, now: () => new Date(at) })
  cleanups.push(() => kernel.stop())
  const panel = await startPanel({ paths })
  cleanups.push(() => panel.close())
  const token = panelToken(paths)
  const setClock = async (when: number) => {
    at = when
    await eventually(() => kernel.clock.lastTickAt?.getTime() === at)
  }

  adapter.receive({ from: 'eli', text: 'Please compare the three Postgres hosting options.' })
  adapter.receive({ from: 'zed', text: 'hello?' })
  await eventually(() => read(paths, 'SELECT 1 FROM triggers').length === 2 && read(paths, 'SELECT 1 FROM pairing_codes').length === 1)
  const [trigger] = read<{ trigger_id: string, envelope_id: string }>(paths, `
    SELECT t.trigger_id, t.envelope_id FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.text LIKE 'Please compare%'
  `)
  const { ticketId } = kernel.gateway.tickets.createFromTrigger({
    triggerId: trigger!.trigger_id, class: 'task', title: 'Compare Postgres hosts', scope: 'Compare three Postgres hosting options.',
    criteria: [{ text: 'Three options compared', quote: 'the three Postgres hosting options' }, { text: 'Prices cited' }],
  })
  kernel.gateway.tickets.park(ticketId, 'budget-pct', 'kernel')
  const get = async <T>(path: string) => {
    const res = await call(panel, path, { token })
    expect(res.status).toBe(200)
    return JSON.parse(res.text) as T
  }
  return { paths, adapter, kernel, panel, token, ticketId, envelopeId: trigger!.envelope_id, setClock, get }
}

describe('panel v0', () => {
  it('the page carries no data; every API call needs the token and this loopback Host', async () => {
    const { panel, token } = await boot()
    expect(panel.openUrl).toBe(`${panel.url}#${token}`)
    const page = await call(panel, '/')
    expect(page.status).toBe(200)
    expect(page.headers['content-security-policy']).toContain("default-src 'none'")
    expect(page.text).not.toContain(token)
    expect((await call(panel, '/api/state')).status).toBe(401)
    expect((await call(panel, '/api/state', { token: 'x'.repeat(token.length) })).status).toBe(401)
    expect((await call(panel, '/api/state', { token, host: 'evil.example:80' })).status).toBe(421)
    expect((await call(panel, '/api/state', { token })).status).toBe(200)
    expect((await call(panel, '/api/pause', { method: 'POST', token, body: { paused: 'yes' } })).status).toBe(400)
  })

  it('needs: the parked Ticket and the pairing; header: running, held, attention; healthy means no problems', async () => {
    const { kernel, adapter, ticketId, get } = await boot()
    kernel.gateway.alert('test-alert', 'Something to see.')
    await eventually(() => adapter.sent.some(m => m.text === 'Something to see.'))
    const state = await get<PanelState>('/api/state')
    // Both arrived at the same fake instant, so their order is not part of the contract.
    expect(state.needs.map(n => [n.kind, n.ref === ticketId ? 'ticket' : n.kind === 'pairing' ? 'account' : n.ref, n.detail]).sort())
      .toEqual([['parked', 'ticket', 'parked: budget-pct'], ['pairing', 'account', expect.stringMatching(/^send \/pair \S+ as <name> to accept$/)]].sort())
    expect(state.header).toMatchObject({ running: 0, held: { held: 0, digest: 0 }, spend: { pct: 0, capPct: null }, attention: { target: 15 } })
    expect(state.header.attention.unprompted).toBeGreaterThanOrEqual(1)
    expect(state.header.attention.byPurpose.alert).toBe(1)
    expect(state.health).toEqual([])
    expect(state.paused).toBe(false)
  })

  it('the kill-switch button pauses and resumes the kernel like /pause all; a broken routine shows in health', async () => {
    const { paths, panel, token, setClock, get } = await boot()
    const paused = await call(panel, '/api/pause', { method: 'POST', token, body: { paused: true } })
    expect(JSON.parse(paused.text)).toEqual({ paused: true })
    let state = await get<PanelState>('/api/state')
    expect(state.paused).toBe(true)
    expect(state.health.map(h => h.kind)).toEqual(['paused'])
    expect(read(paths, "SELECT actor FROM ledger WHERE kind = 'kernel.paused'")).toEqual([{ actor: 'owner:panel' }])
    expect(JSON.parse((await call(panel, '/api/pause', { method: 'POST', token, body: { paused: false } })).text)).toEqual({ paused: false })

    mkdirSync(join(paths.osHome, 'routines'), { recursive: true })
    writeFileSync(join(paths.osHome, 'routines', 'brief.md'), '---\nid: brief\ntiming: { kind: daily, at: "07:30" }\nscope: Summarise my open Tickets.\n---\nShort.\n')
    await setClock(new Date(2026, 10, 9, 10, 1).getTime())
    writeFileSync(join(paths.osHome, 'routines', 'brief.md'), '---\nid: brief\ntiming: { kind: daily, at: "99:99" }\n---\n')
    await setClock(new Date(2026, 10, 9, 10, 2).getTime())
    state = await get<PanelState>('/api/state')
    expect(state.health).toEqual([{ kind: 'routine', text: expect.stringMatching(/^The routine file brief\.md is not loaded: /) }])
    // A file broken from the start (never compiled) shows too; fixing it clears the problem.
    writeFileSync(join(paths.osHome, 'routines', 'other.md'), 'no front matter')
    await setClock(new Date(2026, 10, 9, 10, 3).getTime())
    expect((await get<PanelState>('/api/state')).health.map(h => h.text.split(':')[0])).toEqual(['The routine file brief.md is not loaded', 'The routine file other.md is not loaded'])
    writeFileSync(join(paths.osHome, 'routines', 'brief.md'), '---\nid: brief\ntiming: { kind: daily, at: "07:30" }\nscope: Summarise my open Tickets.\n---\nShort.\n')
    await setClock(new Date(2026, 10, 9, 10, 4).getTime())
    expect((await get<PanelState>('/api/state')).health.map(h => h.text.split(':')[0])).toEqual(['The routine file other.md is not loaded'])
  })

  it('what happened: a Ticket (by id, prefix or its message) traces message → gate → Ticket → criteria → park', async () => {
    const { ticketId, envelopeId, get } = await boot()
    const byId = await get<PanelTrace>(`/api/trace?q=${ticketId}`)
    expect(byId.matched).toBe(`Ticket ${ticketId.slice(0, 8)}… "Compare Postgres hosts"`)
    const kinds = byId.steps.map(s => s.kind)
    expect(kinds.slice(0, 2)).toEqual(['message', 'gate'])
    expect(kinds).toEqual(expect.arrayContaining(['ticket', 'criterion', 'event', 'outbox', 'ledger']))
    expect(byId.steps.find(s => s.kind === 'gate')!.text).toMatch(/^owner sender → row \d+: explicit \(Policy revision 1\)$/)
    expect(byId.steps.filter(s => s.kind === 'criterion').map(s => s.text)).toEqual(['Three options compared (said: "the three Postgres hosting options")', 'Prices cited (assumed)'])
    expect(byId.steps.find(s => s.kind === 'event')!.text).toBe('park by kernel: budget-pct')
    expect((await get<PanelTrace>(`/api/trace?q=${ticketId.slice(0, 10)}`)).matched).toBe(byId.matched)
    expect((await get<PanelTrace>(`/api/trace?q=${envelopeId}`)).matched).toBe(byId.matched)
  })

  it('what happened: a message without a Ticket, a Person, and nothing', async () => {
    const { paths, ticketId, get } = await boot()
    const [zed] = read<{ envelope_id: string }>(paths, "SELECT envelope_id FROM envelopes WHERE text = 'hello?'")
    const message = await get<PanelTrace>(`/api/trace?q=${zed!.envelope_id}`)
    expect(message.steps.map(s => s.kind).slice(0, 2)).toEqual(['message', 'gate'])
    expect(message.steps[0]!.text).toBe('zed on fake: "hello?"')
    const [owner] = read<{ display_name: string }>(paths, "SELECT display_name FROM persons WHERE class = 'owner'")
    const person = await get<PanelTrace>(`/api/trace?q=${encodeURIComponent(owner!.display_name.toUpperCase())}`)
    expect(person.related).toEqual([{ ref: ticketId, title: 'Compare Postgres hosts' }])
    expect(await get<PanelTrace>('/api/trace?q=no-such-thing')).toEqual({ matched: null, steps: [], related: [] })
  })

  it('a stopped kernel is a clear 503, not a hang', async () => {
    const { kernel, panel, token } = await boot()
    await kernel.stop()
    cleanups.splice(0, 1)
    const res = await call(panel, '/api/state', { token })
    expect(res.status).toBe(503)
    expect(JSON.parse(res.text).error).toMatch(/^The kernel is not reachable/)
  })

  it('chat platforms: shown without secret values; a token typed in is saved through the kernel and never sent back', async () => {
    const { paths, token } = await boot()
    // Never the owner's real store: point gateway.yaml at one in this temp home.
    const store = join(paths.osHome, 'store.yaml')
    writeFileSync(join(paths.osHome, 'gateway.yaml'), `credentialsFile: ${JSON.stringify(store)}\n`)
    const panel = await startPanel({ paths })
    cleanups.push(() => panel.close())
    const secret = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
    expect((await call(panel, '/api/platforms')).status).toBe(401)
    expect((await call(panel, '/api/platforms', { method: 'POST', token, body: { platform: 'myspace' } })).status).toBe(400)
    const refused = await call(panel, '/api/platforms', { method: 'POST', token, body: { platform: 'discord', enabled: true } })
    expect(refused.status).toBe(400)
    expect(JSON.parse(refused.text).error).toBe('Discord needs its Discord bot token before it can be on')

    const saved = await call(panel, '/api/platforms', { method: 'POST', token, body: { platform: 'telegram', secrets: { tokenRef: secret } } })
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.text)).toEqual({ text: 'Telegram is saved and off.' })
    expect(readFileSync(store, 'utf8')).toContain(secret)
    const view = await call(panel, '/api/platforms', { token })
    expect(view.text).not.toContain(secret)
    const telegram = (JSON.parse(view.text) as PlatformsView).platforms.find(p => p.id === 'telegram')!
    expect(telegram).toMatchObject({ enabled: false, state: 'off', secrets: [{ ref: 'TELEGRAM_BOT_TOKEN', set: true }] })
    expect(read<{ actor: string }>(paths, "SELECT actor FROM ledger WHERE kind = 'platform.changed'")).toEqual([{ actor: 'owner:panel' }])
  })
})

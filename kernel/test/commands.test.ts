import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { inWindow, parseQuietWindow } from '../src/gateway/quiet.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
const clients: KernelClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const k of running.splice(0)) await k.stop()
})

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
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

/** Owner `eli`, and `sam` paired as trusted; the clock is settable. */
async function boot(start = new Date(2026, 10, 9, 10, 0)) {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = start.getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 30, now: () => new Date(at) })
  running.push(kernel)
  adapter.receive({ from: 'sam', text: 'hello' })
  await eventually(() => adapter.sent.length === 1)
  const code = /code: (\S{4}-\S{4})/.exec(adapter.sent[0]!.text)![1]!
  adapter.receive({ from: 'eli', text: '', command: { name: 'pair', args: `${code.toLowerCase()} as Sam` } })
  await eventually(() => adapter.sent.length === 2)
  const client = await KernelClient.connectTo(paths)
  clients.push(client)
  return { paths, adapter, kernel, client, setTime: (d: Date) => { at = d.getTime() }, advance: (ms: number) => { at += ms } }
}

const sentTo = (adapter: FakeAdapter, chat: string) => adapter.sent.filter(m => m.platformChatId === chat).map(m => m.text)

describe('kernel chat commands', () => {
  it('/pair from the owner pairs; the command and its answer never reach the host', async () => {
    const { adapter, client, paths } = await boot()
    expect(adapter.sent[1]!.text).toBe('Paired fake:sam as Sam. They can talk to me now.')
    const { triggers } = await client.call('triggers.claim', { max: 10 })
    expect(triggers.map(t => t.command?.name ?? t.text)).toEqual([])
    adapter.receive({ from: 'sam', text: 'hi again' })
    await eventually(() => read(paths, "SELECT 1 FROM triggers WHERE gate_result = 'explicit' AND account_id = 'fake:sam'").length === 1)
  })

  it('only the owner runs owner commands; a trusted Person runs /quiet only in a DM', async () => {
    const { adapter } = await boot()
    adapter.receive({ from: 'sam', text: '', command: { name: 'pause', args: 'all' } })
    adapter.receive({ from: 'sam', text: '', kind: 'group', chat: 'team', addressed: true, command: { name: 'quiet', args: '22:00-07:00' } })
    adapter.receive({ from: 'sam', text: '', command: { name: 'quiet', args: '22:00-07:00' } })
    await eventually(() => adapter.sent.length === 5)
    expect(adapter.sent.slice(2).map(m => m.text)).toEqual([
      'Only my owner can use /pause.',
      'Only my owner can use /quiet in a group.',
      "Quiet hours 22:00–07:00: I'll hold ordinary messages to you until they end.",
    ])
    expect(running[0]!.gateway.paused).toBe(false)
  })

  it('/pause all holds everything but its own confirmation; /resume releases in order', async () => {
    const { adapter, client, paths } = await boot()
    adapter.receive({ from: 'eli', text: '', command: { name: 'pause', args: 'all' } })
    await eventually(() => adapter.sent.length === 3)
    expect(adapter.sent[2]!.text).toMatch(/^Paused\./)
    adapter.receive({ from: 'sam', text: 'anyone?' })
    await eventually(() => read(paths, "SELECT 1 FROM triggers WHERE gate_result = 'hold'").length === 1)
    await client.call('gateway.enqueue', { threadId: 'fake:eli', purpose: 'answer', text: 'late answer', idempotencyKey: 'x1' })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(adapter.sent).toHaveLength(3)
    adapter.receive({ from: 'eli', text: '', command: { name: 'resume', args: '' } })
    await eventually(() => adapter.sent.length === 5)
    expect(sentTo(adapter, 'eli').slice(-2)).toEqual(['late answer', 'Resumed. Held messages go out now, in order.'])
    expect(read(paths, "SELECT t.gate_result FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.text = 'anyone?'")).toEqual([{ gate_result: 'explicit' }])
  })

  it('/quiet holds `next` messages to that Person until the window ends', async () => {
    const { adapter, client, setTime } = await boot(new Date(2026, 10, 9, 23, 0))
    adapter.receive({ from: 'eli', text: '', command: { name: 'quiet', args: '22:00-07:00' } })
    await eventually(() => adapter.sent.length === 3)
    await client.call('gateway.enqueue', { threadId: 'fake:eli', purpose: 'answer', text: 'night answer', idempotencyKey: 'q1' })
    await client.call('gateway.enqueue', { threadId: 'fake:sam', purpose: 'answer', text: 'sam is not quiet', idempotencyKey: 'q2' })
    await eventually(() => adapter.sent.length === 4)
    expect(adapter.sent[3]!.text).toBe('sam is not quiet')
    setTime(new Date(2026, 10, 10, 7, 1))
    await eventually(() => adapter.sent.length === 5)
    expect(adapter.sent[4]!.text).toBe('night answer')
  })

  it('/sethome makes that Thread the home for owner alerts; /platform list shows adapter states', async () => {
    const { adapter } = await boot()
    adapter.receive({ from: 'eli', text: '', chat: 'eli-2', command: { name: 'sethome', args: '' } })
    adapter.receive({ from: 'eli', text: '', command: { name: 'platform', args: 'list' } })
    await eventually(() => adapter.sent.length === 4)
    expect(adapter.sent[2]!.text).toBe('This chat is now your home for alerts and digests.')
    expect(adapter.sent[3]!.text).toBe('fake: running')
    for (let i = 0; i < 22; i++) adapter.receive({ from: 'sam', text: `spam ${i}` })
    await eventually(() => adapter.sent.some(m => m.text.startsWith('Throttled')))
    expect(adapter.sent.find(m => m.text.startsWith('Throttled'))!.platformChatId).toBe('eli-2')
  })
})

describe('quiet windows', () => {
  it('parses HH:MM-HH:MM and wraps past midnight', () => {
    expect(parseQuietWindow('22:00-07:00')).toEqual({ from: '22:00', to: '07:00' })
    expect(parseQuietWindow('25:00-07:00')).toBeNull()
    expect(parseQuietWindow('07:00-07:00')).toBeNull()
    expect(inWindow(new Date(2026, 0, 1, 23, 30), '22:00', '07:00')).toBe(true)
    expect(inWindow(new Date(2026, 0, 1, 6, 59), '22:00', '07:00')).toBe(true)
    expect(inWindow(new Date(2026, 0, 1, 7, 0), '22:00', '07:00')).toBe(false)
    expect(inWindow(new Date(2026, 0, 1, 13, 0), '12:00', '14:00')).toBe(true)
  })
})

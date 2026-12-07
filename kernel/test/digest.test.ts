import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { compose, latestSlot } from '../src/gateway/digest.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
afterEach(async () => {
  for (const k of running.splice(0)) await k.stop()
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

/** Local time on a November 2026 day (digest and quiet hours use the machine's zone). */
const local = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute)

describe('digest composition', () => {
  const item = (n: number, words = 3) => ({ itemId: `i${n}`, personId: 'p', text: Array.from({ length: words }, (_, i) => `w${n}-${i}`).join(' ') })

  it('the slot is the latest digest time at or before now', () => {
    expect(latestSlot(local(9, 8, 30), '08:30')).toEqual(local(9, 8, 30))
    expect(latestSlot(local(9, 8, 29), '08:30')).toEqual(local(8, 8, 30))
    expect(latestSlot(local(9, 23, 0), '08:30')).toEqual(local(9, 8, 30))
  })

  it('one line per item, long lines cut, at most maxItems, within the word cap; the rest wait', () => {
    const { text, shown } = compose(local(9, 8, 30), [item(1), item(2, 40), item(3)], { maxItems: 2, lineWords: 5 }, 250)
    expect(shown.map(i => i.itemId)).toEqual(['i1', 'i2'])
    expect(text).toBe('Digest for Mon 9 Nov:\n• w1-0 w1-1 w1-2\n• w2-0 w2-1 w2-2 w2-3 w2-4…\n(1 more in the next digest)')
    const capped = compose(local(9, 8, 30), [item(1, 20), item(2, 20), item(3, 20)], { maxItems: 8, lineWords: 28 }, 50)
    expect(capped.shown).toHaveLength(1)
    expect(capped.text.split(/\s+/).length).toBeLessThanOrEqual(50)
  })
})

/** Owner `eli` with a direct chat; trusted `sam` paired, with his own; the fake clock starts Mon 9 Nov 07:00 local. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = local(9, 7).getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 20, now: () => new Date(at) })
  running.push(kernel)
  const setClock = async (when: Date) => {
    at = when.getTime()
    await eventually(() => kernel.clock.lastTickAt?.getTime() === at)
  }
  adapter.receive({ from: 'eli', text: 'hi' })
  adapter.receive({ from: 'sam', text: 'hello' })
  await eventually(() => read(paths, 'SELECT code FROM pairing_codes').length === 1)
  const code = read<{ code: string }>(paths, 'SELECT code FROM pairing_codes')[0]!.code
  expect(kernel.gateway.identity.pair(code, 'fake:eli', 'Sam').ok).toBe(true)
  const thread = (chat: string) => read<{ thread_id: string }>(paths, 'SELECT thread_id FROM threads WHERE platform_chat_id = ?', chat)[0]!.thread_id
  let n = 0
  /** A `digest`-severity result, as routine and inferred work produce. */
  const later = (chat: string, text: string) => kernel.gateway.outbox.enqueue(
    { threadId: thread(chat), purpose: 'result', severity: 'digest', text, idempotencyKey: `later-${++n}` },
    kernel.gateway.tickets['policy'].current().policy.gateway, kernel.gateway.paused,
  ).itemId
  const digestsSent = (chat: string) => adapter.sent.filter(m => m.platformChatId === chat && m.text.startsWith('Digest for'))
  return { paths, adapter, kernel, setClock, later, digestsSent }
}

describe('daily digest on the kernel clock', () => {
  it('folds each Person\'s digest items into one message at 08:30; later items wait for the next day', async () => {
    const { paths, adapter, setClock, later, digestsSent } = await boot()
    const a = later('eli', 'Morning brief: 3 meetings, 2 PRs need review.')
    const b = later('eli', 'Inferred: renewed the staging certificate.')
    const s = later('sam', 'Your Node 18 repo list is ready.')
    await setClock(local(9, 8, 29))
    expect(digestsSent('eli')).toEqual([])
    expect(adapter.sent.some(m => m.text.includes('Morning brief'))).toBe(false)

    await setClock(local(9, 8, 30))
    await eventually(() => digestsSent('eli').length === 1 && digestsSent('sam').length === 1)
    expect(digestsSent('eli')[0]!.text).toBe('Digest for Mon 9 Nov:\n• Morning brief: 3 meetings, 2 PRs need review.\n• Inferred: renewed the staging certificate.')
    expect(digestsSent('sam')[0]!.text).toBe('Digest for Mon 9 Nov:\n• Your Node 18 repo list is ready.')
    const folded = read<{ item_id: string, state: string, folded_into: string }>(paths,
      'SELECT item_id, state, folded_into FROM outbox_items WHERE item_id IN (?, ?, ?) ORDER BY seq', a, b, s)
    expect(folded.map(r => r.state)).toEqual(['sent', 'sent', 'sent'])
    expect(folded[0]!.folded_into).toBe(folded[1]!.folded_into)
    expect(folded[2]!.folded_into).not.toBe(folded[0]!.folded_into)

    // Nothing is ever sent alone; an item after the slot waits for tomorrow's digest, not a second one today.
    later('eli', 'Weekly cleanup finished.')
    await setClock(local(9, 18))
    await setClock(local(10, 8, 29))
    expect(digestsSent('eli')).toHaveLength(1)
    await setClock(local(10, 8, 31))
    await eventually(() => digestsSent('eli').length === 2)
    expect(digestsSent('eli')[1]!.text).toBe('Digest for Tue 10 Nov:\n• Weekly cleanup finished.')
    expect(adapter.sent.filter(m => !m.text.startsWith('Digest for')).some(m => /Morning brief|cleanup|Node 18 repo/.test(m.text))).toBe(false)
    expect(read(paths, 'SELECT person_id FROM digest_runs')).toHaveLength(3)
  })

  it('no items, no digest; a kernel asleep at the slot sends it once on its next tick', async () => {
    const { paths, later, setClock, digestsSent } = await boot()
    await setClock(local(9, 9))
    expect(read(paths, 'SELECT 1 FROM digest_runs')).toEqual([])
    later('eli', 'Overnight backup verified.')
    await setClock(local(10, 14))
    await eventually(() => digestsSent('eli').length === 1)
    await setClock(local(10, 15))
    expect(digestsSent('eli')).toHaveLength(1)
  })

  it('over maxItems: the rest wait for the next day; still one digest per day', async () => {
    const { later, setClock, digestsSent } = await boot()
    for (let i = 1; i <= 10; i++) later('eli', `Item number ${i}.`)
    await setClock(local(9, 8, 30))
    await eventually(() => digestsSent('eli').length === 1)
    expect(digestsSent('eli')[0]!.text.split('\n')).toHaveLength(1 + 8 + 1)
    expect(digestsSent('eli')[0]!.text).toMatch(/\(2 more in the next digest\)$/)
    await setClock(local(9, 12))
    expect(digestsSent('eli')).toHaveLength(1)
    await setClock(local(10, 8, 30))
    await eventually(() => digestsSent('eli').length === 2)
    expect(digestsSent('eli')[1]!.text).toBe('Digest for Tue 10 Nov:\n• Item number 9.\n• Item number 10.')
  })

  it('quiet hours hold the digest until they end; the kill switch holds it until resume', async () => {
    const { adapter, kernel, later, setClock, digestsSent } = await boot()
    adapter.receive({ from: 'eli', text: '', command: { name: 'quiet', args: '22:00-09:00' } })
    await eventually(() => adapter.sent.some(m => /quiet/i.test(m.text)))
    later('eli', 'Morning brief: nothing urgent.')
    await setClock(local(9, 8, 30))
    await setClock(local(9, 8, 45))
    expect(digestsSent('eli')).toEqual([])
    await setClock(local(9, 9, 0))
    await eventually(() => digestsSent('eli').length === 1)

    kernel.gateway.pause('test')
    later('eli', 'Second day brief.')
    await setClock(local(10, 9, 30))
    await setClock(local(10, 9, 31))
    expect(digestsSent('eli')).toHaveLength(1)
    kernel.gateway.resume('test')
    await eventually(() => digestsSent('eli').length === 2)
  })
})

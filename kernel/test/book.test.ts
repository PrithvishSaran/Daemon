import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { findDue } from '../src/book/dates.ts'
import { extractCommitments } from '../src/book/rules.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

/** Monday 9 Nov 2026, 10:00 local. */
const MONDAY = new Date(2026, 10, 9, 10, 0)

describe('due dates by code', () => {
  it.each([
    ['by Friday', '2026-11-13'],
    ['tomorrow', '2026-11-10'],
    ['on Monday', '2026-11-16'],
    ['next Friday', '2026-11-20'],
    ['by end of the week', '2026-11-13'],
    ['in 2 weeks', '2026-11-23'],
    ['on 3 Jan', '2027-01-03'],
    ['by Dec 24th', '2026-12-24'],
    ['by 2026-11-30', '2026-11-30'],
    ['Thursday at 5pm', '2026-11-12T17:00'],
    ['at 9am', '2026-11-10T09:00'],
    ['at 14:30', '2026-11-09T14:30'],
  ])('%s → %s', (phrase, at) => {
    expect(findDue(`I'll do it ${phrase}.`, MONDAY)?.at).toBe(at)
  })

  it('ordinary words that look like dates are not dates', () => {
    expect(findDue('I sat in the sun and wed my notes', MONDAY)).toBeNull()
    expect(findDue('I may 2x the budget', MONDAY)).toBeNull()
  })
})

describe('commitment rules', () => {
  it('keeps the exact sentence as the quote and states what is owed without the date', () => {
    const [c] = extractCommitments('Thanks! I\'ll send Sam the slides by Thursday. Talk soon.', MONDAY)
    expect(c).toEqual({
      kind: 'person-owes', what: 'send Sam the slides', counterparty: 'Sam',
      quote: 'I\'ll send Sam the slides by Thursday.', due: { at: '2026-11-12', text: 'Thursday', index: 28 },
    })
  })

  it('a reminder names what to remind about', () => {
    const [c] = extractCommitments('remind me at 6pm to take the bins out', MONDAY)
    expect(c?.what).toBe('Remind: take the bins out')
    expect(c?.due?.at).toBe('2026-11-09T18:00')
  })

  it('a request to daemon counts only when the message is addressed to it', () => {
    expect(extractCommitments('Can you send me the deck by Monday?', MONDAY, { addressed: false })).toEqual([])
    expect(extractCommitments('Can you send me the deck by Monday?', MONDAY, { addressed: true })).toHaveLength(1)
  })
})

interface FixtureMessage {
  from: 'owner' | 'trusted' | 'known'
  text: string
  group?: boolean
  addressed?: boolean
  quoted?: string[]
  expect: Array<{ kind: string, quote: string, due?: string }>
}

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

/** A kernel whose clock starts on MONDAY and moves two minutes per message (below the flood limit). */
async function bootWithPeople() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = MONDAY.getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50, now: () => new Date(at) })
  running.push(kernel)
  const advance = () => { at += 120_000 }

  adapter.receive({ from: 'sam', text: 'hi, can I talk to daemon?' })
  await eventually(() => read(paths, 'SELECT code FROM pairing_codes').length === 1)
  const code = read<{ code: string }>(paths, "SELECT code FROM pairing_codes")[0]!.code
  expect(kernel.gateway.identity.pair(code, 'fake:eli', 'Sam').ok).toBe(true)
  advance()
  return { paths, adapter, kernel, advance }
}

describe('Book extraction over 60 fixture messages', () => {
  it('precision ≥ 0.85 and no entry from quoted or known-sender text', async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'book-messages.json'), 'utf8')) as { messages: FixtureMessage[] }
    expect(fixture.messages).toHaveLength(60)
    const { paths, adapter, advance } = await bootWithPeople()
    const account = { owner: 'eli', trusted: 'sam', known: 'kim' } as const

    for (const [i, m] of fixture.messages.entries()) {
      adapter.receive({
        from: account[m.from], text: m.text, quoted: (m.quoted ?? []).map(text => ({ text })),
        ...(m.group ? { kind: 'group', chat: 'team', addressed: m.addressed ?? false } : {}),
      }, `book-${i}`)
      advance()
    }
    await eventually(() => read(paths, "SELECT 1 FROM envelopes WHERE platform_message_id LIKE 'm-book-%'").length === 60)

    const entries = read<{ quote: string, kind: string, due_at: string | null, text: string, account_id: string }>(paths, `
      SELECT b.quote, b.kind, b.due_at, e.text, e.account_id FROM book_entries b JOIN envelopes e ON e.envelope_id = b.source_envelope_id
    `)
    let correct = 0
    for (const entry of entries) {
      const message = fixture.messages.find(m => m.text === entry.text && `fake:${account[m.from]}` === entry.account_id)
      const expected = message?.expect.find(x => x.kind === entry.kind && x.quote === entry.quote && (x.due ?? null) === entry.due_at)
      if (expected) correct++
    }
    const expectedTotal = fixture.messages.reduce((n, m) => n + m.expect.length, 0)
    const precision = correct / entries.length
    const recall = correct / expectedTotal
    console.info(`Book extraction: ${entries.length} entries, ${correct} correct, precision ${precision.toFixed(3)}, recall ${recall.toFixed(3)} (${correct}/${expectedTotal})`)

    expect(precision).toBeGreaterThanOrEqual(0.85)
    expect(recall).toBeGreaterThanOrEqual(0.8)
    const fromKnown = entries.filter(e => e.account_id === 'fake:kim')
    const quotedTexts = fixture.messages.flatMap(m => m.quoted ?? [])
    const fromQuoted = entries.filter(e => quotedTexts.some(q => q.includes(e.quote) || e.quote.includes(q)))
    expect(fromKnown).toEqual([])
    expect(fromQuoted).toEqual([])
  })
})

describe('book_note and book_close through the kernel', () => {
  it('the Desk can note and close only entries of the Person it is talking to', async () => {
    const { paths, adapter, advance } = await bootWithPeople()
    adapter.receive({ from: 'eli', text: 'Remind me to call mum on Friday.' })
    advance()
    adapter.receive({ from: 'sam', text: 'remind me to buy milk tomorrow' })
    await eventually(() => read(paths, 'SELECT 1 FROM book_entries').length === 2)
    const client = await KernelClient.connectTo(paths)
    try {
      const [ownerEntry] = read<{ entry_id: string }>(paths, "SELECT entry_id FROM book_entries WHERE quote LIKE 'Remind me to call mum%'")
      const { triggers } = await client.call('triggers.claim', { max: 10 })
      const fromSam = triggers.find(t => t.accountId === 'fake:sam' && t.text.includes('milk'))!
      const fromRaj = triggers.find(t => t.accountId === 'fake:eli')!

      await expect(client.call('book.close', { triggerId: fromSam.triggerId, entryId: ownerEntry!.entry_id })).rejects.toMatchObject({ code: 'not-yours' })
      await client.call('book.note', { triggerId: fromRaj.triggerId, entryId: ownerEntry!.entry_id, text: 'She prefers evenings.' })
      await client.call('book.close', { triggerId: fromRaj.triggerId, entryId: ownerEntry!.entry_id, note: 'Called.' })
      await expect(client.call('book.close', { triggerId: fromRaj.triggerId, entryId: ownerEntry!.entry_id })).rejects.toMatchObject({ code: 'closed' })

      expect(read(paths, 'SELECT kind, actor, text FROM book_events WHERE entry_id = ? ORDER BY seq', ownerEntry!.entry_id)).toEqual([
        { kind: 'created', actor: 'rule', text: null },
        { kind: 'note', actor: 'desk', text: 'She prefers evenings.' },
        { kind: 'closed', actor: 'desk', text: 'Called.' },
      ])
      expect(read(paths, 'SELECT text, seen_at FROM book_inbox WHERE entry_id = ?', ownerEntry!.entry_id)).toEqual([{ text: 'She prefers evenings.', seen_at: null }])
    } finally {
      client.close()
    }
  })
})

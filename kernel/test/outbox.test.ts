import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { GatewayPolicySchema } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Identity } from '../src/gateway/identity.ts'
import { Intake } from '../src/gateway/intake.ts'
import { Outbox, OutboxRefused, withoutLocalLinks, wordCount } from '../src/gateway/outbox.ts'
import { OutboxSender } from '../src/gateway/sender.ts'
import { Memory } from '../src/memory/memory.ts'
import { Ledger } from '../src/ledger.ts'
import { tempHome } from './helpers.ts'

const POLICY = GatewayPolicySchema.parse({})

function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  let now = new Date('2026-11-07T10:00:00Z')
  const clock = () => now
  const ledger = new Ledger(db, clock)
  const identity = new Identity(db, ledger, clock)
  const intake = new Intake({ db, identity, ledger, rawDir: join(paths.osHome, 'raw'), now: clock })
  const outbox = new Outbox(db, clock)
  const adapter = new FakeAdapter()
  const sender = new OutboxSender(outbox, new Map([['fake', adapter]]), new AbortController().signal)
  // A Thread exists once someone has written on it.
  intake.accept({
    platform: 'fake', platformEventId: '1', account: { platformUserId: 'eli', isBot: false },
    conversation: { platformChatId: 'eli', kind: 'dm' }, addressedToAgent: true, platformMessageId: 'm1', text: 'hi', quoted: [], raw: {},
  }, { floodPerMinute: 20, listedBots: [] })
  return { db, outbox, adapter, sender, advance: (ms: number) => { now = new Date(now.getTime() + ms) } }
}

const draft = (purpose: 'ack' | 'answer' | 'result', key: string, text = `${purpose} text`) =>
  ({ threadId: 'fake:eli', purpose, text, idempotencyKey: key })

describe('outbox', () => {
  it('captures late replies once across restart, leaving the old capture prefix forgotten', () => {
    const { db, outbox } = setup()
    try {
      new Identity(db, new Ledger(db)).linkOwnerAccounts(['fake:eli'], 'test')
      const envelope = String(db.prepare('SELECT envelope_id FROM envelopes').get()!.envelope_id)
      const queue = (name: string) => outbox.enqueue({ ...draft('answer', name, name), replyToEnvelopeId: envelope }, POLICY, false).itemId
      const deliver = (id: string) => {
        outbox.markSending(id)
        outbox.markSent(id, id)
      }
      const late = queue('late')
      deliver(queue('forgotten'))
      db.exec("INSERT INTO capture_cursors VALUES ('kernel:outbox', 2, '2026-01-01')")
      deliver(queue('backlog'))
      const memory = () => new Memory(db, new Ledger(db))
      expect(memory().captureDelivered()).toBe(1)
      deliver(queue('newer'))
      expect(memory().captureDelivered()).toBe(1)
      deliver(late)
      expect(memory().captureDelivered()).toBe(1)
      expect(memory().captureDelivered()).toBe(0)
      expect(db.prepare('SELECT text FROM mem_messages ORDER BY rowid').all().map(r => r.text)).toEqual(['backlog', 'newer', 'late'])
    } finally { db.close() }
  })

  it('ack, result, ack with a failing first send: order stays ack → result; the second ack is refused', async () => {
    const { outbox, adapter, sender, advance } = setup()
    outbox.enqueue(draft('ack', 'ack:t1'), POLICY, false)
    outbox.enqueue(draft('result', 'result:t1'), POLICY, false)
    expect(() => outbox.enqueue(draft('ack', 'ack:t1'), POLICY, false)).toThrow(OutboxRefused)
    adapter.failNextSends = 1
    await sender.drain(POLICY.outbox)
    expect(adapter.sent).toEqual([])
    advance(5_000)
    await sender.drain(POLICY.outbox)
    expect(adapter.sent.map(m => m.text)).toEqual(['ack text', 'result text'])
  })

  it('refuses a 200-word ack and has no purpose for progress updates', () => {
    const { outbox } = setup()
    const long = Array.from({ length: 200 }, () => 'word').join(' ')
    expect(() => outbox.enqueue(draft('ack', 'a', long), POLICY, false)).toThrow(/cap is 60/)
    expect(() => outbox.enqueue({ ...draft('ack', 'b', long.split(' ').slice(0, 80).join(' ')), forWorkTicket: true }, POLICY, false)).not.toThrow()
    expect(() => outbox.enqueue({ ...draft('answer', 'c'), purpose: 'progress' as 'answer' }, POLICY, false)).toThrow()
  })

  it('names local addresses in daemon\'s own words, one word for one, so the message can go', () => {
    const { outbox } = setup()
    const cases: Array<[string, string]> = [
      ['see http://127.0.0.1:3090/x?y=1 now', 'see local-port-3090 now'],
      ['open localhost:8080', 'open local-port-8080'],
      ['on https://localhost/admin.', 'on the-work-machine'],
      ['served on 0.0.0.0:5173, and [::1]:4000', 'served on local-port-5173, and local-port-4000'],
      ['nothing local at example.com:443', 'nothing local at example.com:443'],
    ]
    for (const [text, named] of cases) {
      expect(withoutLocalLinks(text)).toBe(named)
      expect(wordCount(withoutLocalLinks(text))).toBe(wordCount(text))
    }
    cases.forEach(([text], i) => expect(() => outbox.enqueue(draft('result', `named-${i}`, withoutLocalLinks(text)), POLICY, false)).not.toThrow())
  })

  it('refuses localhost links and unknown threads', () => {
    const { outbox } = setup()
    expect(() => outbox.enqueue(draft('result', 'r', 'see http://127.0.0.1:3090/x'), POLICY, false)).toThrow(/localhost/)
    expect(() => outbox.enqueue(draft('result', 'r2', 'open localhost:8080'), POLICY, false)).toThrow(/localhost/)
    expect(() => outbox.enqueue({ ...draft('answer', 'x'), threadId: 'fake:nobody' }, POLICY, false)).toThrow(/no thread/)
  })

  it('replies under the original message when asked', async () => {
    const { db, outbox, adapter, sender } = setup()
    const envelopeId = String((db.prepare('SELECT envelope_id FROM envelopes').get() as { envelope_id: string }).envelope_id)
    outbox.enqueue({ ...draft('answer', 'a1'), replyToEnvelopeId: envelopeId }, POLICY, false)
    await sender.drain(POLICY.outbox)
    expect(adapter.sent[0]?.replyToPlatformMessageId).toBe('m1')
  })

  it('backs off 5 s doubling, fails after maxAttempts, then the next item on the Thread goes', async () => {
    const { outbox, adapter, sender, advance } = setup()
    const { itemId } = outbox.enqueue(draft('answer', 'a1'), POLICY, false)
    outbox.enqueue(draft('answer', 'a2', 'second'), POLICY, false)
    adapter.failNextSends = POLICY.outbox.maxAttempts
    for (let i = 0; i < POLICY.outbox.maxAttempts; i++) {
      await sender.drain(POLICY.outbox)
      advance(POLICY.outbox.maxBackoffMs)
    }
    expect(outbox.state(itemId)).toBe('failed')
    await sender.drain(POLICY.outbox)
    expect(adapter.sent.map(m => m.text)).toEqual(['second'])
  })

  it('a send that hangs is given up after the send timeout, so one stuck platform cannot hold every message', async () => {
    const { outbox, adapter } = setup()
    const hung = {
      platform: 'fake',
      send: (_m: unknown, signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
    }
    const sender = new OutboxSender(outbox, new Map([['fake', hung as unknown as typeof adapter]]), new AbortController().signal, 50)
    const { itemId } = outbox.enqueue(draft('answer', 'h1'), POLICY, false)
    const finished = await Promise.race([sender.drain(POLICY.outbox).then(() => 'drained'), new Promise(resolve => setTimeout(resolve, 2000, 'stuck'))])
    expect(finished).toBe('drained')
    expect(outbox.state(itemId)).not.toBe('sending')
  })

  it('crash recovery: an item caught mid-send is re-sent once with a visible label; a stale one fails', async () => {
    const { db, outbox, adapter, sender, advance } = setup()
    const fresh = outbox.enqueue(draft('answer', 'a1', 'fresh'), POLICY, false)
    outbox.markSending(fresh.itemId)
    expect(outbox.recoverAfterCrash(POLICY.outbox)).toEqual({ requeued: 1, failed: 0 })
    await sender.drain(POLICY.outbox)
    expect(adapter.sent[0]?.text).toBe('♻️ Recovered message, may be a duplicate:\nfresh')

    const stale = outbox.enqueue(draft('answer', 'a2', 'stale'), POLICY, false)
    outbox.markSending(stale.itemId)
    advance(25 * 3_600_000)
    expect(outbox.recoverAfterCrash(POLICY.outbox)).toEqual({ requeued: 0, failed: 1 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM delivery_receipts').get()).toEqual({ n: 1 })
  })

  it('kill switch: held items wait, then go in order on resume', async () => {
    const { outbox, adapter, sender } = setup()
    outbox.enqueue(draft('answer', 'a1', 'one'), POLICY, false)
    outbox.holdAll()
    outbox.enqueue(draft('answer', 'a2', 'two'), POLICY, true)
    await sender.drain(POLICY.outbox)
    expect(adapter.sent).toEqual([])
    outbox.resumeAll()
    await sender.drain(POLICY.outbox)
    expect(adapter.sent.map(m => m.text)).toEqual(['one', 'two'])
  })
})

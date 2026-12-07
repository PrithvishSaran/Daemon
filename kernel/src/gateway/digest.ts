import type { DatabaseSync } from 'node:sqlite'
import { localDay } from '../budget/meter.ts'
import { transaction } from '../db/open-writer.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Outbox } from './outbox.ts'
import { wordCount } from './outbox.ts'

/**
 * The daily digest: `digest`-severity items are never sent alone. Once a day,
 * at Policy `gateway.digest.at` (local time), each Person's items created before that slot are folded
 * into one `digest` message to their home Thread. A folded item is marked sent, with `folded_into`
 * naming the digest that carried it. One digest per Person per slot day (`digest_runs`); a kernel
 * that was down at the slot sends it on its next tick. The digest itself is `next`, so quiet hours
 * and the kill switch hold it like any other unprompted message.
 */

interface Pending {
  readonly itemId: string
  readonly personId: string
  readonly text: string
}

export class Digests {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly outbox: Outbox
  private readonly paused: () => boolean
  private readonly homeThread: (personId: string) => string | null
  /** The owner's would-accept line for the day before a slot, composed at digest time. */
  private readonly ownerLine: (slot: Date) => string | null

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, outbox: Outbox, paused: () => boolean, homeThread: (personId: string) => string | null
    ownerLine?: (slot: Date) => string | null
  }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.outbox = deps.outbox
    this.paused = deps.paused
    this.homeThread = deps.homeThread
    this.ownerLine = deps.ownerLine ?? (() => null)
  }

  /** Called by the clock. */
  tick(now: Date): void {
    const settings = this.policy.current().policy.gateway
    const slot = latestSlot(now, settings.digest.at)
    const day = localDay(slot)
    const byPerson = new Map<string, Pending[]>()
    for (const item of this.pending(slot)) {
      const list = byPerson.get(item.personId) ?? []
      list.push(item)
      byPerson.set(item.personId, list)
    }
    // A line with no outbox item behind it (itemId ''): shown first, never folded.
    const owner = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
    const line = owner && !this.db.prepare('SELECT 1 FROM digest_runs WHERE person_id = ? AND day = ?').get(String(owner.person_id), day) ? this.ownerLine(slot) : null
    if (owner && line !== null) byPerson.set(String(owner.person_id), [{ itemId: '', personId: String(owner.person_id), text: line }, ...byPerson.get(String(owner.person_id)) ?? []])
    for (const [personId, items] of byPerson) {
      if (this.db.prepare('SELECT 1 FROM digest_runs WHERE person_id = ? AND day = ?').get(personId, day)) continue
      // No Thread to reach them on yet: the items wait for a later slot.
      const threadId = this.homeThread(personId)
      if (threadId === null) continue
      const { text, shown } = compose(slot, items, settings.digest, settings.wordCaps.digest)
      transaction(this.db, () => {
        const { itemId } = this.outbox.enqueue({ threadId, purpose: 'digest', severity: 'next', text, idempotencyKey: `digest:${personId}:${day}` }, settings, this.paused())
        const fold = this.db.prepare("UPDATE outbox_items SET folded_into = ?, state = 'sent', updated_at = ? WHERE item_id = ?")
        const folded = shown.filter(item => item.itemId !== '')
        for (const item of folded) fold.run(itemId, now.toISOString(), item.itemId)
        this.db.prepare('INSERT INTO digest_runs (person_id, day, item_id, folded, at) VALUES (?, ?, ?, ?, ?)').run(personId, day, itemId, folded.length, now.toISOString())
        this.ledger.append({ kind: 'digest.sent', actor: 'clock', subject: personId, data: { day, item: itemId, folded: folded.length, waiting: items.length - shown.length } })
      })
    }
  }

  /**
   * Unfolded `digest` items created at or before the slot, oldest first, each with the Person it is
   * for: the Ticket's recipient, else the Person of a direct Thread, else the owner.
   */
  private pending(slot: Date): Pending[] {
    return this.db.prepare(`
      SELECT o.item_id, o.text, COALESCE(
        (SELECT deliver_person_id FROM tickets WHERE ticket_id = o.ticket_id),
        (SELECT a.person_id FROM threads t JOIN thread_participants tp ON tp.thread_id = t.thread_id JOIN accounts a ON a.account_id = tp.account_id
          WHERE t.thread_id = o.thread_id AND t.kind = 'dm' AND a.person_id IS NOT NULL LIMIT 1),
        (SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1)) AS person_id
      FROM outbox_items o
      WHERE o.severity = 'digest' AND o.folded_into IS NULL AND o.state IN ('queued', 'held') AND o.created_at <= ?
      ORDER BY o.seq
    `).all(slot.toISOString()).filter(r => r.person_id !== null).map(r => ({ itemId: String(r.item_id), personId: String(r.person_id), text: String(r.text) }))
  }
}

/** The most recent `HH:MM` local time at or before `now`. */
export function latestSlot(now: Date, at: string): Date {
  const [h, m] = at.split(':').map(Number) as [number, number]
  const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m)
  if (slot > now) slot.setDate(slot.getDate() - 1)
  return slot
}

/** One line per item (cut to `lineWords`), at most `maxItems` and within the word cap; the rest wait. */
export function compose(slot: Date, items: readonly Pending[], limits: { maxItems: number, lineWords: number }, cap: number): { text: string, shown: Pending[] } {
  const header = `Digest for ${slot.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}:`
  const lines: string[] = []
  const shown: Pending[] = []
  const footerWords = 6
  let words = wordCount(header)
  for (const item of items.slice(0, limits.maxItems)) {
    const parts = item.text.trim().split(/\s+/)
    const line = `• ${parts.length > limits.lineWords ? `${parts.slice(0, limits.lineWords).join(' ')}…` : parts.join(' ')}`
    if (words + wordCount(line) + footerWords > cap) break
    words += wordCount(line)
    lines.push(line)
    shown.push(item)
  }
  const waiting = items.length - shown.length
  if (waiting > 0) lines.push(`(${waiting} more in the next digest)`)
  return { text: [header, ...lines].join('\n'), shown }
}

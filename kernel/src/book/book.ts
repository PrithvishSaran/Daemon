import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import { extractCommitments } from './rules.ts'

/**
 * The Book: open loops both ways, each with an exact quote. Entries come from the
 * Level 0 rules over an owner's or trusted Person's own words; the Desk can add notes to and close
 * the entries of the Person it is talking to, and nothing else.
 */

export class BookRefused extends Error {
  readonly code: 'no-entry' | 'not-yours' | 'closed'

  constructor(code: BookRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

const SPEAKERS = new Set(['owner', 'trusted'])

export class Book {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date

  constructor(db: DatabaseSync, ledger: Ledger, now: () => Date = () => new Date()) {
    this.db = db
    this.ledger = ledger
    this.now = now
  }

  /**
   * Runs the commitment rules over one stored message. Only an owner or trusted speaker's own text
   * is read: the `quoted` column is never touched, commands are skipped, and anyone else's message
   * creates nothing. Idempotent per message and quote, so boot replay cannot double an entry.
   */
  captureEnvelope(envelopeId: string): string[] {
    const row = this.db.prepare(`
      SELECT e.envelope_id, e.thread_id, e.text, e.addressed, e.command_name, t.sender_class, a.person_id
      FROM envelopes e JOIN triggers t ON t.envelope_id = e.envelope_id JOIN accounts a ON a.account_id = e.account_id
      WHERE e.envelope_id = ?
    `).get(envelopeId)
    if (!row || !SPEAKERS.has(String(row.sender_class)) || row.person_id === null || row.command_name !== null) return []
    const now = this.now()
    const commitments = extractCommitments(String(row.text), now, { addressed: row.addressed === 1 })
    if (commitments.length === 0) return []
    return transaction(this.db, () => {
      const created: string[] = []
      for (const c of commitments) {
        const entryId = `b_${uuidv7(now.getTime()).replaceAll('-', '').slice(-12)}`
        const inserted = this.db.prepare(`
          INSERT INTO book_entries (entry_id, person_id, kind, counterparty, what, quote, source_envelope_id, thread_id,
            due_at, due_text, origin, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rule', 'open', ?) ON CONFLICT DO NOTHING
        `).run(entryId, String(row.person_id), c.kind, c.counterparty, c.what, c.quote, envelopeId, String(row.thread_id),
          c.due?.at ?? null, c.due?.text ?? null, now.toISOString())
        if (inserted.changes !== 1) continue
        this.event(entryId, 'created', 'rule', null)
        created.push(entryId)
      }
      if (created.length > 0) this.ledger.append({ kind: 'book.created', actor: 'rule', subject: envelopeId, data: { entries: created } })
      return created
    })
  }

  /** A Ticket's own entry (origin `ticket`): "daemon owes <person> <what>". Caller holds the transaction. */
  openForTicket(input: { personId: string, threadId: string, what: string, quote: string, envelopeId: string | null, ticketId: string }): string {
    const now = this.now()
    const entryId = `b_${uuidv7(now.getTime()).replaceAll('-', '').slice(-12)}`
    this.db.prepare(`
      INSERT INTO book_entries (entry_id, person_id, kind, what, quote, source_envelope_id, thread_id, origin, ticket_id, status, created_at)
      VALUES (?, ?, 'agent-owes', ?, ?, ?, ?, 'ticket', ?, 'open', ?)
    `).run(entryId, input.personId, input.what, input.quote, input.envelopeId, input.threadId, input.ticketId, now.toISOString())
    this.event(entryId, 'created', 'ticket', null)
    return entryId
  }

  /** A note for a Ticket's next leg, from whoever the caller has already checked may write it. */
  inboxNote(entryId: string, actor: string, text: string, sourceTriggerId: string | null): string {
    const noteId = uuidv7()
    this.event(entryId, 'note', actor, text)
    this.db.prepare('INSERT INTO book_inbox (note_id, entry_id, actor, text, at, source_trigger_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(noteId, entryId, actor, text, this.now().toISOString(), sourceTriggerId)
    return noteId
  }

  /** Closes an entry on behalf of its Ticket (the result was delivered, or the Ticket was stopped). */
  closeForTicket(entryId: string, actor: string, note: string): void {
    const closed = this.db.prepare("UPDATE book_entries SET status = 'closed', closed_at = ? WHERE entry_id = ? AND status = 'open'")
      .run(this.now().toISOString(), entryId)
    if (closed.changes === 1) this.event(entryId, 'closed', actor, note)
  }

  /** A delivered Ticket that its requester reopens owes again. */
  reopenForTicket(entryId: string, actor: string): void {
    const reopened = this.db.prepare("UPDATE book_entries SET status = 'open', closed_at = NULL WHERE entry_id = ? AND status = 'closed'").run(entryId)
    if (reopened.changes === 1) this.event(entryId, 'created', actor, 'reopened')
  }

  /** `book_note`: adds a note for whoever works the entry; it waits in the entry's inbox. */
  note(entryId: string, personId: string, actor: string, text: string): void {
    transaction(this.db, () => {
      this.ownOpenEntry(entryId, personId)
      this.event(entryId, 'note', actor, text)
      this.db.prepare('INSERT INTO book_inbox (note_id, entry_id, actor, text, at) VALUES (?, ?, ?, ?, ?)')
        .run(uuidv7(), entryId, actor, text, this.now().toISOString())
    })
  }

  /** `book_close`: the loop is done (or dropped); an optional note says how. */
  close(entryId: string, personId: string, actor: string, note: string | undefined): void {
    transaction(this.db, () => {
      this.ownOpenEntry(entryId, personId)
      this.db.prepare("UPDATE book_entries SET status = 'closed', closed_at = ? WHERE entry_id = ?").run(this.now().toISOString(), entryId)
      this.event(entryId, 'closed', actor, note ?? null)
      this.ledger.append({ kind: 'book.closed', actor, subject: entryId })
    })
  }

  private ownOpenEntry(entryId: string, personId: string): void {
    const entry = this.db.prepare('SELECT person_id, status FROM book_entries WHERE entry_id = ?').get(entryId)
    if (!entry) throw new BookRefused('no-entry', `no Book entry ${entryId}`)
    if (entry.person_id !== personId) throw new BookRefused('not-yours', `entry ${entryId} belongs to someone else`)
    if (entry.status !== 'open') throw new BookRefused('closed', `entry ${entryId} is already closed`)
  }

  private event(entryId: string, kind: 'created' | 'note' | 'closed', actor: string, text: string | null): void {
    this.db.prepare('INSERT INTO book_events (entry_id, kind, actor, text, at) VALUES (?, ?, ?, ?, ?)')
      .run(entryId, kind, actor, text, this.now().toISOString())
  }
}

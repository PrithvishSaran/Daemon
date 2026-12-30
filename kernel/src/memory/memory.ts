import type { DatabaseSync } from 'node:sqlite'
import { instructionScan } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import { extractFacts } from './facts.ts'
import { redactSecrets } from './redact.ts'

/**
 * Memory Level 0: capture, stated facts by rule, the card, and forgetting. No model
 * calls, ever. Owner only: nothing from any other Person is stored. Capture reads what the
 * kernel already holds, so the only text that can enter memory is the owner's own words and the
 * replies daemon actually delivered to them; memory blocks, tool output and quoted text never can.
 */

export class MemoryRefused extends Error {
  readonly code: 'not-owner' | 'not-asked' | 'not-in-message' | 'refused-by-filter'

  constructor(code: MemoryRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

export interface CardLine {
  /** The fact the line shows; for a `learned` line, the first fact it rests on. */
  readonly factId: string
  /** `pinned` and `stated` lines are facts verbatim; `learned` lines are the dream's. */
  readonly kind: 'pinned' | 'stated' | 'learned'
  readonly text: string
  readonly at: string
  /** A `learned` line's supporting facts. */
  readonly factIds?: readonly string[]
}

export interface ForgetPlan {
  readonly terms: string[]
  readonly factIds: string[]
  readonly messageIds: string[]
}

const CARD_LINES = 15
const RECEIPT_CURSOR = 'kernel:receipts'
const LEGACY_CURSOR = 'kernel:outbox'
const CUTOVER = 'kernel:outbox-cutover'
const LAST_ROWID = 'memory_last_rowid'
/** Replies to the owner's messages; alerts, pairing notes and digests are not conversation. */
const CAPTURED_PURPOSES = new Set(['answer', 'result', 'ack', 'question'])
const ASKED_TO_REMEMBER = /\b(?:remember|don't forget|do not forget|note that|keep in mind|make a note)\b/i
const STOP_WORDS = new Set('the a an and or but to of in on at for with from by about that this it is are was be my me i you your what about forget all'.split(' '))

export class Memory {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date

  private readonly legacySeq: number
  private readonly cutover: number

  constructor(db: DatabaseSync, ledger: Ledger, now: () => Date = () => new Date()) {
    this.db = db
    this.ledger = ledger
    this.now = now
    // Older installs tracked enqueue order. Record the receipt boundary before
    // the gateway starts, so upgrading never imports previously forgotten replies.
    this.legacySeq = Number(db.prepare('SELECT sent FROM capture_cursors WHERE session_id = ?').get(LEGACY_CURSOR)?.sent ?? 0)
    if (this.legacySeq > 0) {
      db.prepare(`
        INSERT OR IGNORE INTO capture_cursors (session_id, sent, updated_at)
        SELECT ?, COALESCE(MAX(rowid), 0), ? FROM delivery_receipts
      `).run(CUTOVER, now().toISOString())
    }
    this.cutover = Number(db.prepare('SELECT sent FROM capture_cursors WHERE session_id = ?').get(CUTOVER)?.sent ?? 0)
  }

  /** Captures the owner's own words from one stored message, plus the facts its sentences state. */
  captureEnvelope(envelopeId: string): void {
    const row = this.db.prepare(`
      SELECT e.thread_id, e.text, e.addressed, e.command_name, e.received_at, t.sender_class, a.person_id
      FROM envelopes e JOIN triggers t ON t.envelope_id = e.envelope_id JOIN accounts a ON a.account_id = e.account_id
      WHERE e.envelope_id = ?
    `).get(envelopeId)
    if (!row || row.sender_class !== 'owner' || row.command_name !== null || String(row.text).trim() === '') return
    const personId = String(row.person_id)
    transaction(this.db, () => {
      const messageId = this.insertMessage(personId, String(row.thread_id), `envelope:${envelopeId}`, null, String(row.received_at), 'person', String(row.text))
      if (!messageId) return
      const text = this.messageText(messageId)
      let added = 0
      for (const hit of extractFacts(text, { addressed: row.addressed === 1 })) {
        if (this.addFact(personId, hit.kind, hit.text, [{ messageId, quote: hit.quote }], 'pattern')) added++
      }
      if (added > 0) this.rebuildCard(personId)
    })
  }

  /**
   * One message of the owner's chat in daemon's own app: their words (with the facts they
   * state) or daemon's reply to them. The app is behind the owner's sign-in, so its `user` messages
   * are the owner's; the host sends only those and plain-text replies, never tool output.
   */
  captureApp(personId: string, message: { sessionId: string, seq: number, role: 'person' | 'agent', text: string }): boolean {
    return transaction(this.db, () => {
      const messageId = this.insertMessage(personId, `app:${message.sessionId}`, `app:${message.sessionId}:${message.seq}`, message.sessionId, this.now().toISOString(), message.role, message.text)
      if (!messageId) return false
      if (message.role === 'person') {
        let added = 0
        for (const hit of extractFacts(this.messageText(messageId), { addressed: true })) {
          if (this.addFact(personId, hit.kind, hit.text, [{ messageId, quote: hit.quote }], 'pattern')) added++
        }
        if (added > 0) this.rebuildCard(personId)
      }
      return true
    })
  }

  /** Receipts are append-only. A retry in one thread may arrive after newer replies in another. */
  captureDelivered(): number {
    const cursor = Number(this.db.prepare('SELECT sent FROM capture_cursors WHERE session_id = ?').get(RECEIPT_CURSOR)?.sent ?? 0)
    const rows = this.db.prepare(`
      SELECT r.rowid AS receipt, o.item_id, o.purpose, o.thread_id, o.text, r.delivered_at, e.command_name, a.person_id, p.class
      FROM delivery_receipts r JOIN outbox_items o ON o.item_id = r.item_id
      LEFT JOIN envelopes e ON e.envelope_id = o.reply_to_envelope_id
      LEFT JOIN accounts a ON a.account_id = e.account_id LEFT JOIN persons p ON p.person_id = a.person_id
      WHERE r.rowid > ? AND (r.rowid > ? OR o.seq > ?) ORDER BY r.rowid LIMIT 500
    `).all(cursor, this.cutover, this.legacySeq)
    // Skip the old prefix once even if there are no new deliveries. An idle
    // tick then needs no write transaction. Only the kernel writes this DB.
    const last = rows.at(-1)
    const through = last ? Number(last.receipt) : this.cutover
    if (through <= cursor) return 0
    return transaction(this.db, () => {
      let captured = 0
      for (const row of rows) {
        // Replies to commands (/pair, /forget, …) are not conversation, just as the commands are not.
        if (row.class !== 'owner' || row.command_name !== null || !CAPTURED_PURPOSES.has(String(row.purpose))) continue
        if (this.insertMessage(String(row.person_id), String(row.thread_id), `outbox:${String(row.item_id)}`, null, String(row.delivered_at), 'agent', String(row.text))) captured++
      }
      this.db.prepare(`
        INSERT INTO capture_cursors (session_id, sent, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (session_id) DO UPDATE SET sent = excluded.sent, updated_at = excluded.updated_at
      `).run(RECEIPT_CURSOR, through, this.now().toISOString())
      return captured
    })
  }

  /**
   * `/remember` (command) or `memory_remember` (the Desk, on the owner's request). A Desk-supplied
   * fact must be an exact part of the owner's message that asked for it, so the model cannot add
   * anything the owner did not say.
   */
  remember(personId: string, text: string, from: { envelopeId: string, viaDesk: boolean }): string {
    const envelope = this.db.prepare(`
      SELECT e.text, t.sender_class FROM envelopes e JOIN triggers t ON t.envelope_id = e.envelope_id WHERE e.envelope_id = ?
    `).get(from.envelopeId)
    if (!envelope || envelope.sender_class !== 'owner') throw new MemoryRefused('not-owner', 'memory keeps only what my owner asks me to')
    const fact = redactSecrets(text.trim().replace(/[\s.!]+$/, ''))
    if (from.viaDesk) {
      const said = normalize(redactSecrets(String(envelope.text)))
      if (!ASKED_TO_REMEMBER.test(said)) throw new MemoryRefused('not-asked', 'the owner did not ask to remember anything in this message')
      if (!said.includes(normalize(fact))) throw new MemoryRefused('not-in-message', 'a remembered fact must be words the owner actually wrote')
    }
    return transaction(this.db, () => {
      const messageId = this.insertMessage(personId, this.threadOf(from.envelopeId), `envelope:${from.envelopeId}`, null, this.now().toISOString(), 'person', String(envelope.text))
        ?? this.messageIdFor(`envelope:${from.envelopeId}`)
      // An explicit remember outranks an earlier forget of the same words.
      for (const s of this.suppressionsFor(personId)) {
        if (suppresses(s.term, fact)) this.db.prepare('DELETE FROM suppressions WHERE id = ?').run(s.id)
      }
      const factId = this.addFact(personId, 'pinned', fact, [{ messageId, quote: fact }], 'command')
      if (!factId) throw new MemoryRefused('refused-by-filter', 'that reads as an instruction about someone else, not a fact about you')
      this.rebuildCard(personId)
      return factId
    })
  }

  /** Any fact kind; Level 1's deriver writes deductive and inductive facts through here. */
  addFact(personId: string, kind: 'pinned' | 'stated' | 'explicit' | 'deductive' | 'inductive', text: string, evidence: Array<{ messageId: string, quote: string }>, origin: 'command' | 'pattern' | 'deriver' | 'dream', premises: readonly string[] = [], details: { keywords?: readonly string[], confidence?: string } = {}): string | null {
    const scanned = instructionScan(text)
    if (scanned) {
      this.ledger.append({ kind: 'memory.refused', actor: 'kernel', subject: personId, data: { reason: scanned } })
      return null
    }
    if (this.suppressionsFor(personId).some(s => suppresses(s.term, text))) return null
    const existing = this.db.prepare("SELECT id, kind FROM mem_facts WHERE person_id = ? AND status = 'active' AND lower(text) = lower(?)").get(personId, text)
    if (existing) {
      if (kind === 'pinned' && existing.kind !== 'pinned') this.db.prepare("UPDATE mem_facts SET kind = 'pinned', updated_at = ? WHERE id = ?").run(this.now().toISOString(), String(existing.id))
      return String(existing.id)
    }
    const id = `f_${uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)}`
    const at = this.now().toISOString()
    this.db.prepare(`
      INSERT INTO mem_facts (id, person_id, kind, text, keywords, evidence, premises, confidence, origin, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(id, personId, kind, text, (details.keywords ?? []).join(' '), JSON.stringify(evidence), JSON.stringify(premises), details.confidence ?? null, origin, at, at)
    return id
  }

  /** `/forget <what>`, step 1: what would be deleted (shown to the owner before anything is). */
  planForget(personId: string, what: string): ForgetPlan {
    const terms = forgetTerms(what).slice(0, 8)
    if (terms.length === 0) return { terms, factIds: [], messageIds: [] }
    // Every term must match: "/forget my test-bench parrot" is about the parrot, not every test.
    const match = terms.map(t => `"${t}"`).join(' AND ')
    const factIds = this.db.prepare(`
      SELECT f.id FROM mem_facts_fts JOIN mem_facts f ON f.rowid = mem_facts_fts.rowid WHERE mem_facts_fts MATCH ? AND f.person_id = ?
    `).all(match, personId).map(r => String(r.id))
    const messageIds = this.db.prepare(`
      SELECT m.id FROM mem_messages_fts JOIN mem_messages m ON m.rowid = mem_messages_fts.rowid WHERE mem_messages_fts MATCH ? AND m.person_id = ?
    `).all(match, personId).map(r => String(r.id))
    return { terms, factIds, messageIds }
  }

  /**
   * `/forget`, step 2 (after Confirm): real deletion. Cascades to every fact whose evidence cites a
   * deleted message or whose premises cite a deleted fact, rewrites the card, and suppresses the
   * terms so nothing re-learns or recalls them. The ledger records counts, never the text.
   */
  forget(personId: string, plan: ForgetPlan): { facts: number, messages: number } {
    return transaction(this.db, () => {
      const messages = new Set(plan.messageIds)
      const facts = new Set(plan.factIds)
      const all = this.db.prepare('SELECT id, evidence, premises FROM mem_facts WHERE person_id = ?').all(personId)
      for (let grew = true; grew;) {
        grew = false
        for (const f of all) {
          const id = String(f.id)
          if (facts.has(id)) continue
          const cites = (JSON.parse(String(f.evidence)) as Array<{ messageId: string }>).some(e => messages.has(e.messageId))
            || (JSON.parse(String(f.premises)) as string[]).some(p => facts.has(p))
          if (cites) {
            facts.add(id)
            grew = true
          }
        }
      }
      for (const f of all) {
        if (!facts.has(String(f.id))) continue
        for (const e of JSON.parse(String(f.evidence)) as Array<{ messageId: string }>) messages.add(e.messageId)
      }
      const deleteFact = this.db.prepare('DELETE FROM mem_facts WHERE id = ? AND person_id = ?')
      for (const id of facts) deleteFact.run(id, personId)
      this.keepRowidsUsed()
      // A summary can paraphrase a forgotten quote without any lexical overlap.
      // Deriver ranges refer to message rowids, so resolve them before deletion.
      if (messages.size) {
        this.db.prepare(`
          DELETE FROM mem_episodes WHERE source = 'deriver' AND session_id = ?
          AND EXISTS (
            SELECT 1 FROM mem_messages m WHERE m.person_id = ? AND m.rowid BETWEEN from_seq AND to_seq
              AND m.id IN (SELECT value FROM json_each(?))
          )
        `).run(`deriver:${personId}`, personId, JSON.stringify([...messages]))
      }
      const deleteMessage = this.db.prepare('DELETE FROM mem_messages WHERE id = ? AND person_id = ?')
      for (const id of messages) deleteMessage.run(id, personId)
      // Level 1 leftovers: deriver summaries that mention the terms, and replaced cards citing a deleted fact.
      if (plan.terms.length > 0) {
        this.db.prepare(`
          DELETE FROM mem_episodes WHERE rowid IN (SELECT rowid FROM mem_episodes_fts WHERE mem_episodes_fts MATCH ?)
            AND EXISTS (SELECT 1 FROM json_each(mem_episodes.person_ids) WHERE value = ?)
        `).run(plan.terms.map(t => `"${t}"`).join(' AND '), personId)
      }
      for (const old of this.db.prepare('SELECT revision, lines FROM mem_card_history WHERE person_id = ?').all(personId)) {
        const cited = (JSON.parse(String(old.lines)) as Array<{ factIds?: string[], factId?: string }>).flatMap(l => l.factIds ?? (l.factId ? [l.factId] : []))
        if (cited.some(id => facts.has(id))) this.db.prepare('DELETE FROM mem_card_history WHERE person_id = ? AND revision = ?').run(personId, Number(old.revision))
      }
      const suppress = this.db.prepare('INSERT INTO suppressions (id, person_id, term, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
      if (plan.terms.length > 0) suppress.run(uuidv7(), personId, plan.terms.join(' '), this.now().toISOString())
      this.rebuildCard(personId)
      this.ledger.append({ kind: 'memory.forgot', actor: personId, data: { facts: facts.size, messages: messages.size, terms: plan.terms.length } })
      return { facts: facts.size, messages: messages.size }
    })
  }

  /** For `/memory`. */
  status(personId: string): { pinned: number, stated: number, derived: number, messages: number, lastCapture: string | null, card: CardLine[] } {
    const count = (sql: string) => Number((this.db.prepare(sql).get(personId) as { n: number }).n)
    return {
      pinned: count("SELECT COUNT(*) AS n FROM mem_facts WHERE person_id = ? AND status = 'active' AND kind = 'pinned'"),
      stated: count("SELECT COUNT(*) AS n FROM mem_facts WHERE person_id = ? AND status = 'active' AND kind = 'stated'"),
      derived: count("SELECT COUNT(*) AS n FROM mem_facts WHERE person_id = ? AND status = 'active' AND kind IN ('explicit', 'deductive', 'inductive')"),
      messages: count('SELECT COUNT(*) AS n FROM mem_messages WHERE person_id = ?'),
      lastCapture: (this.db.prepare('SELECT MAX(at) AS at FROM mem_messages WHERE person_id = ?').get(personId)?.at as string | null) ?? null,
      card: this.card(personId),
    }
  }

  card(personId: string): CardLine[] {
    const row = this.db.prepare('SELECT lines FROM mem_cards WHERE person_id = ?').get(personId)
    return row ? JSON.parse(String(row.lines)) as CardLine[] : []
  }

  /**
   * The card: every active pinned fact verbatim, then the dream's `learned` lines
   * (given, or kept from the current card while all their facts are still active), then the newest
   * stated facts no learned line already covers; ≤ 15 lines, deduplicated.
   */
  rebuildCard(personId: string, learned?: readonly CardLine[]): void {
    const active = new Set(this.db.prepare("SELECT id FROM mem_facts WHERE person_id = ? AND status = 'active'").all(personId).map(r => String(r.id)))
    const kept = (learned ?? this.card(personId).filter(l => l.kind === 'learned')).filter(l => (l.factIds ?? []).every(id => active.has(id)))
    const covered = new Set(kept.flatMap(l => l.factIds ?? []))
    const rows = this.db.prepare(`
      SELECT id, kind, text, created_at FROM mem_facts WHERE person_id = ? AND status = 'active' AND kind IN ('pinned', 'stated')
      ORDER BY kind = 'pinned' DESC, CASE kind WHEN 'pinned' THEN created_at END ASC, created_at DESC, uses DESC
    `).all(personId)
    const facts = rows.map(row => ({ factId: String(row.id), kind: row.kind as 'pinned' | 'stated', text: String(row.text), at: String(row.created_at) }))
    const ordered: CardLine[] = [...facts.filter(f => f.kind === 'pinned'), ...kept, ...facts.filter(f => f.kind === 'stated' && !covered.has(f.factId))]
    const seen = new Set<string>()
    const lines: CardLine[] = []
    for (const line of ordered) {
      const key = normalize(line.text)
      if (seen.has(key)) continue
      seen.add(key)
      lines.push(line)
      if (lines.length === CARD_LINES) break
    }
    const source = lines.some(l => l.kind === 'learned') ? 'dream' : 'rules'
    this.db.prepare(`
      INSERT INTO mem_cards (person_id, lines, revision, updated_at, source) VALUES (?, ?, 1, ?, ?)
      ON CONFLICT (person_id) DO UPDATE SET lines = excluded.lines, revision = mem_cards.revision + 1, updated_at = excluded.updated_at, source = excluded.source
    `).run(personId, JSON.stringify(lines), this.now().toISOString(), source)
  }

  /** Redacts and stores; returns the new id, or `null` when that source was already captured. */
  private insertMessage(personId: string, threadId: string, source: string, sessionId: string | null, at: string, role: 'person' | 'agent', text: string): string | null {
    const id = `m_${uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)}`
    const inserted = this.db.prepare(`
      INSERT INTO mem_messages (rowid, id, person_id, thread_id, source, session_id, at, role, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source) DO NOTHING
    `).run(this.lastRowid() + 1, id, personId, threadId, source, sessionId, at, role, redactSecrets(text))
    return inserted.changes === 1 ? id : null
  }

  /**
   * The highest message rowid ever used. The deriver's cursor is a rowid, and SQLite hands out a deleted
   * newest rowid again, so a message after a /forget would look already read.
   */
  private lastRowid(): number {
    return Number(this.db.prepare(`
      SELECT MAX(
        COALESCE((SELECT MAX(rowid) FROM mem_messages), 0),
        COALESCE((SELECT MAX(sent) FROM capture_cursors WHERE session_id LIKE 'deriver:%'), 0),
        COALESCE((SELECT CAST(value AS INTEGER) FROM kernel_state WHERE key = '${LAST_ROWID}'), 0)
      ) AS n
    `).get()!.n)
  }

  /** Before messages are deleted. A batch the host already holds may reach past the cursor, so the cursor alone is not enough. */
  private keepRowidsUsed(): void {
    this.db.prepare('INSERT INTO kernel_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(LAST_ROWID, String(this.lastRowid()))
  }

  private messageText(id: string): string {
    return String(this.db.prepare('SELECT text FROM mem_messages WHERE id = ?').get(id)!.text)
  }

  private messageIdFor(source: string): string {
    return String(this.db.prepare('SELECT id FROM mem_messages WHERE source = ?').get(source)!.id)
  }

  private threadOf(envelopeId: string): string {
    return String(this.db.prepare('SELECT thread_id FROM envelopes WHERE envelope_id = ?').get(envelopeId)!.thread_id)
  }

  private suppressionsFor(personId: string): Array<{ id: string, term: string }> {
    return this.db.prepare('SELECT id, term FROM suppressions WHERE person_id = ?').all(personId).map(r => ({ id: String(r.id), term: String(r.term) }))
  }
}

/** The words `/forget` works with: lower-case letters and digits, three or more long, no stop words. */
function forgetTerms(s: string): string[] {
  return [...new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 3 && !STOP_WORDS.has(t)))]
}

/** A suppression holds one forget's terms, space-joined; it covers a text that has every one of them as a word. */
function suppresses(term: string, text: string): boolean {
  const words = new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u))
  return term.split(' ').every(w => words.has(w))
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim()
}

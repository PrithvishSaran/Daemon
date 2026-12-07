import type { DatabaseSync } from 'node:sqlite'
import type { OriginClass } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'

/**
 * Capture's kernel half: what is worth reflecting on, and the part of an episode only
 * the kernel holds, labelled by origin. A delivered Ticket that failed a check and then passed is a
 * `checker-recovery`; any other delivered Ticket is a `multi-step` candidate the host keeps only
 * when it took enough tool calls with no skill loaded, or as the `fallback` after `fallbackTickets`
 * skipped ones. `/wrong` queues the owner's Desk conversation as a `correction`.
 */

export interface CaptureItem {
  readonly itemId: string
  readonly kind: 'ticket' | 'desk'
  readonly ref: string
  readonly trigger: 'checker-recovery' | 'multi-step' | 'correction' | 'fallback'
  readonly note: string | null
  /** The Ticket's records as spans (empty for a Desk correction). */
  readonly spans: Array<{ origin: OriginClass, label: string, text: string }>
  /** Each leg's dsh session, so the host can project its log. */
  readonly legs: Array<{ number: number, sessionId: string }>
  readonly ticketClass: string | null
}

const CLAIM_LEASE_MS = 30 * 60_000

export class Capture {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.now = deps.now
  }

  /**
   * Called by the clock: queue each Ticket delivered since the last tick, while learning is on. A
   * routine's Ticket (maintenance, self-work) is left out: learning from daemon's own unattended work
   * spends the allowance with no person behind it. The owner's 👎 on one still queues it.
   */
  tick(): void {
    const cursor = Number(this.db.prepare("SELECT value FROM kernel_state WHERE key = 'capture_cursor'").get()?.value ?? 0)
    const rows = this.db.prepare(`
      SELECT e.seq, e.ticket_id, t.requester_kind FROM ticket_events e JOIN tickets t ON t.ticket_id = e.ticket_id
      WHERE e.kind = 'delivered' AND e.seq > ? ORDER BY e.seq
    `).all(cursor)
    if (rows.length === 0) return
    const enabled = this.policy.current().policy.learner.enabled
    transaction(this.db, () => {
      for (const row of rows) {
        const ticketId = String(row.ticket_id)
        if (enabled && row.requester_kind !== 'routine') this.enqueue('ticket', ticketId, this.recovered(ticketId) ? 'checker-recovery' : 'multi-step', null)
      }
      this.db.prepare("INSERT INTO kernel_state (key, value) VALUES ('capture_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .run(String(rows.at(-1)!.seq))
    })
  }

  /** `/wrong`: the owner says the Desk got something wrong in this conversation. */
  correction(deskSessionId: string, note: string): boolean {
    const { learner } = this.policy.current().policy
    if (!learner.enabled && !learner.short.enabled) return false
    return this.enqueue('desk', deskSessionId, 'correction', note.slice(0, 1000))
  }

  /** A thumbs-down on a Ticket's result: the Ticket is reflected on as a correction. */
  ticketCorrection(ticketId: string, note: string): boolean {
    const { learner } = this.policy.current().policy
    if (!learner.enabled && !learner.short.enabled) return false
    return this.enqueue('ticket', ticketId, 'correction', note.slice(0, 1000))
  }

  /** Up to `max` queued items not under a live claim, oldest first. */
  claim(max: number): CaptureItem[] {
    return transaction(this.db, () => {
      const cutoff = new Date(this.now().getTime() - CLAIM_LEASE_MS).toISOString()
      const rows = this.db.prepare(`
        SELECT item_id, kind, ref, trigger, note FROM capture_queue WHERE done_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)
        ORDER BY created_at, item_id LIMIT ?
      `).all(cutoff, max)
      return rows.map((row) => {
        this.db.prepare('UPDATE capture_queue SET claimed_at = ? WHERE item_id = ?').run(this.now().toISOString(), String(row.item_id))
        const kind = row.kind as CaptureItem['kind']
        const ref = String(row.ref)
        const ticket = kind === 'ticket' ? this.db.prepare('SELECT class FROM tickets WHERE ticket_id = ?').get(ref) : undefined
        return {
          itemId: String(row.item_id), kind, ref, trigger: row.trigger as CaptureItem['trigger'], note: row.note === null ? null : String(row.note),
          spans: kind === 'ticket' ? this.ticketSpans(ref) : [],
          legs: kind === 'ticket' ? this.db.prepare('SELECT number, COALESCE(dsh_session_id, session_id) AS session_id FROM legs WHERE ticket_id = ? ORDER BY number').all(ref).map(l => ({ number: Number(l.number), sessionId: String(l.session_id) })) : [],
          ticketClass: ticket ? String(ticket.class) : null,
        }
      })
    })
  }

  /**
   * The host is done with an item. A skipped multi-step Ticket counts toward the fallback: after
   * `fallbackTickets` skips since the last capture, the latest skipped one is queued as `fallback`.
   */
  done(itemId: string, result: 'captured' | 'skipped' | 'failed', detail: string): void {
    transaction(this.db, () => {
      const item = this.db.prepare('SELECT kind, ref, trigger FROM capture_queue WHERE item_id = ? AND done_at IS NULL').get(itemId)
      if (!item) return
      this.db.prepare('UPDATE capture_queue SET done_at = ?, result = ?, detail = ? WHERE item_id = ?').run(this.now().toISOString(), result, detail.slice(0, 500), itemId)
      this.ledger.append({ kind: 'learn.capture', actor: 'learner', subject: String(item.ref), data: { trigger: item.trigger, result, detail: detail.slice(0, 200) } })
      if (result !== 'skipped' || item.kind !== 'ticket') return
      const lastCaptured = (this.db.prepare("SELECT MAX(done_at) AS at FROM capture_queue WHERE result = 'captured'").get()?.at ?? null) as string | null
      const skipped = Number(this.db.prepare("SELECT COUNT(*) AS n FROM capture_queue WHERE result = 'skipped' AND kind = 'ticket' AND (? IS NULL OR done_at > ?)").get(lastCaptured, lastCaptured)!.n)
      if (skipped >= this.policy.current().policy.learner.fallbackTickets) this.enqueue('ticket', String(item.ref), 'fallback', null)
    })
  }

  private enqueue(kind: 'ticket' | 'desk', ref: string, trigger: CaptureItem['trigger'], note: string | null): boolean {
    return this.db.prepare('INSERT INTO capture_queue (item_id, kind, ref, trigger, note, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(uuidv7(this.now().getTime()), kind, ref, trigger, note, this.now().toISOString()).changes === 1
  }

  /** A check failed before the final verdict passed. */
  private recovered(ticketId: string): boolean {
    const rows = this.db.prepare('SELECT result FROM checks WHERE ticket_id = ? AND ended_at IS NOT NULL ORDER BY opened_at').all(ticketId).map(r => String(r.result))
    return rows.at(-1) === 'pass' && rows.includes('fail')
  }

  /** The Ticket's own records, each labelled by who wrote it. */
  private ticketSpans(ticketId: string): CaptureItem['spans'] {
    const spans: CaptureItem['spans'] = []
    const t = this.db.prepare('SELECT t.title, t.requester_kind, t.requester_id, m.scope FROM tickets t JOIN mandates m ON m.ticket_id = t.ticket_id WHERE t.ticket_id = ?').get(ticketId)
    if (!t) return spans
    const requester: OriginClass = t.requester_kind === 'routine' ? 'owner' : t.requester_kind === 'rule' ? 'known' : this.personOrigin(String(t.requester_id))
    const criteria = this.db.prepare('SELECT text, quote FROM ticket_criteria WHERE ticket_id = ? AND rev = (SELECT MAX(rev) FROM ticket_criteria WHERE ticket_id = ?) ORDER BY idx').all(ticketId, ticketId)
    spans.push({ origin: requester, label: 'request', text: [`Title: ${String(t.title)}`, `Scope: ${String(t.scope)}`, ...criteria.map(c => `Done when: ${String(c.text)}`)].join('\n') })
    for (const n of this.db.prepare('SELECT b.actor, b.text FROM book_inbox b JOIN tickets t ON t.entry_id = b.entry_id WHERE t.ticket_id = ? ORDER BY b.at').all(ticketId)) {
      spans.push({ origin: this.actorOrigin(String(n.actor)), label: `note from ${String(n.actor).split(':')[0]}`, text: String(n.text) })
    }
    const contract = this.db.prepare('SELECT contract FROM baton_contracts WHERE ticket_id = ? ORDER BY rev DESC LIMIT 1').get(ticketId)
    if (contract) spans.push({ origin: 'agent', label: 'contract', text: String(contract.contract).slice(0, 3000) })
    for (const r of this.db.prepare('SELECT l.number, r.status, r.summary, r.blocker FROM leg_reports r JOIN legs l ON l.leg_id = r.leg_id WHERE r.ticket_id = ? ORDER BY l.number').all(ticketId)) {
      spans.push({ origin: 'agent', label: `leg ${String(r.number)} handoff (${String(r.status)})`, text: [String(r.summary), r.blocker ? `Blocker: ${String(r.blocker)}` : ''].filter(Boolean).join('\n') })
    }
    for (const c of this.db.prepare('SELECT kind, result, report FROM checks WHERE ticket_id = ? AND ended_at IS NOT NULL ORDER BY opened_at').all(ticketId)) {
      const report = c.report === null ? {} : JSON.parse(String(c.report)) as { judgement?: { criteria?: Array<{ criterion: string, result: string, reason: string }> }, code?: Array<{ criterion: string, exitCode: number | null, output: string }> }
      for (const j of report.judgement?.criteria ?? []) spans.push({ origin: 'agent', label: `${String(c.kind)} check: ${j.criterion} ${j.result}`, text: j.reason })
      for (const run of report.code ?? []) spans.push({ origin: 'tool', label: `${String(c.kind)} code run: ${run.criterion} exit ${String(run.exitCode)}`, text: run.output.slice(-1500) })
    }
    return spans
  }

  private personOrigin(personId: string): OriginClass {
    const cls = this.db.prepare('SELECT class FROM persons WHERE person_id = ?').get(personId)?.class
    return cls === 'owner' ? 'owner' : cls === 'trusted' ? 'trusted' : 'known'
  }

  /** `desk:<person>`, `<class>:<person or account>`, `checker:<check>` (inbox notes). */
  private actorOrigin(actor: string): OriginClass {
    const [head, rest] = [actor.split(':')[0]!, actor.slice(actor.indexOf(':') + 1)]
    if (head === 'checker') return 'agent'
    if (head === 'desk') return this.personOrigin(rest)
    if (head === 'owner' || head === 'trusted') return head
    return head === 'bot-listed' || head === 'bot' ? 'bot' : 'known'
  }
}

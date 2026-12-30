import type { DatabaseSync } from 'node:sqlite'
import {
  type InboxNote, LIVE_STAGES, type TicketCreate, TicketCreateSchema, type TicketView, TicketViewSchema, workspaceName,
} from '@daemon/contract'
import { checkAttach } from './attach.ts'
import type { Book } from '../book/book.ts'
import { transaction } from '../db/open-writer.ts'
import type { Outbox } from '../gateway/outbox.ts'
import { OutboxRefused, withoutLocalLinks } from '../gateway/outbox.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { checkQuotes, renderAck } from './criteria.ts'
import { type DerivedStage, deriveStage } from './stage.ts'

/**
 * The Ticket store: Decision + Ticket + Mandate + Book entry + ack in one transaction,
 * a durable inbox per Ticket, and stage derived from what happened. Mandates never
 * change; authority ends by work ending, a stop, or failed revalidation on resume.
 */

export class TicketRefused extends Error {
  readonly code: 'no-trigger' | 'not-allowed' | 'duplicate' | 'bad-quote' | 'too-long' | 'no-ticket' | 'not-yours' | 'ended' | 'revoked' | 'bad-folder' | 'bad-files'

  constructor(code: TicketRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

export interface LegReportInput {
  readonly status: 'continue' | 'done' | 'blocked' | 'crashed' | 'stopped' | 'budget' | 'interrupted' | 'stalled'
  readonly summary: string
  readonly evidence?: readonly string[]
  readonly next?: readonly string[]
  readonly blocker?: string
  readonly humanAction?: string
  readonly unreadable?: readonly string[]
  readonly rounds: number
}

export type TicketSummary = Pick<TicketView, 'ticketId' | 'title' | 'class' | 'requester' | 'createdAt' | 'stage' | 'reason' | 'legs' | 'lastReport'>

const REQUESTERS = new Set(['owner', 'trusted'])

export class Tickets {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly book: Book
  private readonly outbox: Outbox
  private readonly paused: () => boolean
  private readonly now: () => Date
  /** Daemon's own folders, which no attached folder may overlap. */
  private readonly forbidden: readonly string[]
  /**
   * Where Tickets run: whether a Ticket's machine is an unlinked site, and the one
   * sentence its ack gets when it is. Set by the kernel once the link hub exists.
   */
  machines: {
    readonly offline: (ticketId: string) => boolean
    /** This install's hands world gets no work until its audit passes. */
    readonly auditBlocked?: (ticketId: string) => boolean
    readonly ackSentence: (request: TicketCreate) => string | null
    /** `<machine>:<folder>`: a folder that machine offered, as its path there and the access offered; null when `folder` is not that form. */
    readonly remoteFolder: (folder: string) => { path: string, access: 'read' | 'write' } | { refused: string } | null
  } | null = null

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, book: Book, outbox: Outbox, paused: () => boolean, now: () => Date, forbidden?: readonly string[] }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.book = deps.book
    this.outbox = deps.outbox
    this.paused = deps.paused
    this.now = deps.now
    this.forbidden = deps.forbidden ?? []
  }

  /**
   * `ticket_create` from the Desk. The ack is the request's one reply: it names the work and
   * renders the done criteria, quoted or "(assumed)". One Ticket per Trigger.
   */
  createFromTrigger(input: TicketCreate): { ticketId: string, entryId: string, ackItemId: string } {
    const request = TicketCreateSchema.parse(input)
    const { revision, policy } = this.policy.current()
    return transaction(this.db, () => {
      const trigger = this.db.prepare(`
        SELECT t.trigger_id, t.thread_id, t.envelope_id, t.sender_class, a.person_id, e.text
        FROM triggers t JOIN accounts a ON a.account_id = t.account_id JOIN envelopes e ON e.envelope_id = t.envelope_id
        WHERE t.trigger_id = ? AND t.gate_result = 'explicit'
      `).get(request.triggerId)
      if (!trigger || trigger.person_id === null) throw new TicketRefused('no-trigger', `no explicit request ${request.triggerId}`)
      if (!REQUESTERS.has(String(trigger.sender_class))) throw new TicketRefused('not-allowed', 'only the owner and trusted people can open Tickets')
      if (this.db.prepare('SELECT 1 FROM tickets WHERE idempotency_key = ?').get(`trigger:${request.triggerId}`)) {
        throw new TicketRefused('duplicate', 'this request already has a Ticket')
      }
      const personId = String(trigger.person_id)
      const threadId = String(trigger.thread_id)
      let attach: string | null = null
      if (request.folderMode !== undefined && request.folder === undefined) throw new TicketRefused('bad-folder', 'folderMode needs a folder')
      if (request.folder !== undefined) {
        if (trigger.sender_class !== 'owner') throw new TicketRefused('not-allowed', 'only the owner can attach a folder')
        attach = this.resolveFolder(request.folder, request.folderMode, policy.tickets.attachRoots)
      }
      if (request.files !== undefined && trigger.sender_class !== 'owner') throw new TicketRefused('not-allowed', 'only the owner can hand files to work')

      const checked = checkQuotes(request.criteria, this.requesterTexts(personId, threadId, String(trigger.envelope_id), policy.tickets.quoteLookback))
      if ('missing' in checked) {
        throw new TicketRefused('bad-quote', `these quotes are not the requester's words; drop the quote or use their exact words: ${checked.missing.map(q => `"${q}"`).join(', ')}`)
      }

      const now = this.now()
      const ticketId = uuidv7(now.getTime())
      // A campaign has no total wall time unless asked (each leg has `legMinutes`); its round cap is its leg cap.
      const minutes = request.minutes ?? (request.class === 'quick' ? policy.tickets.quickMinutes : request.class === 'task' ? policy.tickets.taskMinutes : null)
      const maxRounds = request.class === 'quick' ? 1 : request.class === 'task' ? policy.tickets.taskMaxRounds : policy.tickets.campaignMaxLegs
      const quote = String(trigger.text).slice(0, 300) || request.title
      const entryId = this.book.openForTicket({ personId, threadId, what: request.title, quote, envelopeId: String(trigger.envelope_id), ticketId })
      this.db.prepare(`
        INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id,
          source_trigger_id, idempotency_key, budget_pct, budget_minutes, max_rounds, created_at, attach_path, attach_mode)
        VALUES (?, ?, ?, 'person', ?, ?, ?, 'next', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ticketId, request.class, request.title, personId, threadId, personId, entryId, request.triggerId,
        `trigger:${request.triggerId}`, request.budgetPct ?? policy.caps.perTicketPct, minutes, maxRounds, now.toISOString(), attach, request.folderMode ?? null)
      this.insertMandate(ticketId, { strength: 'explicit', revision, scope: request.scope, sender: personId, egressAllow: policy.tickets.egressAllow })
      this.insertCriteria(ticketId, 1, checked.ok)
      this.db.prepare('INSERT INTO ticket_threads (ticket_id, thread_id) VALUES (?, ?)').run(ticketId, threadId)

      let ackItemId: string
      try {
        ackItemId = this.outbox.enqueue({
          threadId, purpose: 'ack', text: withoutLocalLinks([renderAck(request.title, checked.ok), this.machines?.ackSentence(request) ?? null].filter(Boolean).join('\n')), replyToEnvelopeId: String(trigger.envelope_id),
          // Its own key: a restart ack (`ack:<triggerId>`, host down) may already have gone.
          ticketId, forWorkTicket: request.class !== 'quick', idempotencyKey: `ack:ticket:${ticketId}`,
        }, policy.gateway, this.paused()).itemId
      } catch (error) {
        if (error instanceof OutboxRefused && error.code === 'word-cap') throw new TicketRefused('too-long', `the ack would be too long: ${error.message}; shorten the title or criteria`)
        throw error
      }
      this.ledger.append({ kind: 'ticket.created', actor: 'desk', subject: ticketId, data: { class: request.class, trigger: request.triggerId, policyRevision: revision, ...attach === null ? {} : { folder: attach } } })
      return { ticketId, entryId, ackItemId }
    })
  }

  /**
   * A routine occurrence's Ticket: a standing-order Mandate under the current Policy
   * revision and the routine's revision. No ack: nobody asked in chat. One per occurrence id.
   */
  createForRoutine(input: {
    routineId: string, revision: number, policyRevision: number, occurrenceAt: string, threadId: string, title: string, scope: string
    criteria: readonly string[], class: 'quick' | 'task' | 'campaign', severity: 'next' | 'digest', budgetPct: number | null, minutes: number | undefined
    egressAllow: readonly string[]
    /** The routine's folder; always worked on as a copy. */
    folder?: string
  }): string {
    const { policy } = this.policy.current()
    return transaction(this.db, () => {
      const key = `occurrence:${input.routineId}:${input.occurrenceAt}`
      const existing = this.db.prepare('SELECT ticket_id FROM tickets WHERE idempotency_key = ?').get(key)
      if (existing) return String(existing.ticket_id)
      const owner = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
      if (!owner) throw new TicketRefused('no-trigger', 'no owner to deliver to')
      const personId = String(owner.person_id)
      const now = this.now()
      const ticketId = uuidv7(now.getTime())
      const title = input.title.slice(0, 80)
      const entryId = this.book.openForTicket({ personId, threadId: input.threadId, what: title, quote: `routine ${input.routineId}`, envelopeId: null, ticketId })
      const minutes = input.minutes ?? (input.class === 'quick' ? policy.tickets.quickMinutes : input.class === 'campaign' ? policy.tickets.legMinutes : policy.tickets.taskMinutes)
      const attach = input.folder === undefined ? null : this.resolveFolder(input.folder, 'copy', policy.tickets.attachRoots)
      this.db.prepare(`
        INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id,
          source_trigger_id, idempotency_key, budget_pct, budget_minutes, max_rounds, created_at, attach_path, attach_mode)
        VALUES (?, ?, ?, 'routine', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
      `).run(ticketId, input.class, title, input.routineId, input.threadId, personId, input.severity, entryId, key, input.budgetPct, minutes,
        input.class === 'quick' ? 1 : policy.tickets.taskMaxRounds, now.toISOString(), attach, attach === null ? null : 'copy')
      this.insertMandate(ticketId, {
        strength: 'standing-order', revision: input.policyRevision, scope: input.scope, sender: null, egressAllow: input.egressAllow,
        routine: { id: input.routineId, revision: input.revision },
      })
      this.insertCriteria(ticketId, 1, input.criteria.map(text => ({ text, quote: null })))
      this.db.prepare('INSERT INTO ticket_threads (ticket_id, thread_id) VALUES (?, ?)').run(ticketId, input.threadId)
      this.ledger.append({ kind: 'ticket.created', actor: 'clock', subject: ticketId, data: { class: input.class, routine: input.routineId, occurrence: input.occurrenceAt } })
      return ticketId
    })
  }

  /**
   * Work the owner asked for in daemon's app (a session there approved the tool call, or runs in
   * Full access): an explicit Mandate from the owner with no chat Trigger, so no quote is checked and
   * no ack is sent (the session answered). The result goes to the owner's home Thread.
   */
  createForOwner(input: {
    requestId: string, threadId: string, class: 'quick' | 'task' | 'campaign', title: string, scope: string
    criteria: readonly string[], minutes?: number, folder?: string, folderMode?: 'direct' | 'copy'
  }): string {
    const { revision, policy } = this.policy.current()
    return transaction(this.db, () => {
      const key = `app:${input.requestId}`
      if (this.db.prepare('SELECT 1 FROM tickets WHERE idempotency_key = ?').get(key)) throw new TicketRefused('duplicate', 'this request already has a Ticket')
      const owner = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
      if (!owner) throw new TicketRefused('no-trigger', 'no owner to deliver to')
      if (input.folderMode !== undefined && input.folder === undefined) throw new TicketRefused('bad-folder', 'folderMode needs a folder')
      const attach = input.folder === undefined ? null : this.resolveFolder(input.folder, input.folderMode, policy.tickets.attachRoots)
      const personId = String(owner.person_id)
      const now = this.now()
      const ticketId = uuidv7(now.getTime())
      const title = input.title.slice(0, 80)
      const entryId = this.book.openForTicket({ personId, threadId: input.threadId, what: title, quote: `asked in daemon's app: ${title}`, envelopeId: null, ticketId })
      const minutes = input.minutes ?? (input.class === 'quick' ? policy.tickets.quickMinutes : input.class === 'task' ? policy.tickets.taskMinutes : null)
      const maxRounds = input.class === 'quick' ? 1 : input.class === 'task' ? policy.tickets.taskMaxRounds : policy.tickets.campaignMaxLegs
      this.db.prepare(`
        INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id,
          source_trigger_id, idempotency_key, budget_pct, budget_minutes, max_rounds, created_at, attach_path, attach_mode)
        VALUES (?, ?, ?, 'person', ?, ?, ?, 'next', ?, NULL, ?, ?, ?, ?, ?, ?, ?)
      `).run(ticketId, input.class, title, personId, input.threadId, personId, entryId, key, policy.caps.perTicketPct, minutes, maxRounds,
        now.toISOString(), attach, input.folderMode ?? null)
      this.insertMandate(ticketId, { strength: 'explicit', revision, scope: input.scope, sender: personId, egressAllow: policy.tickets.egressAllow })
      this.insertCriteria(ticketId, 1, input.criteria.map(text => ({ text, quote: null })))
      this.db.prepare('INSERT INTO ticket_threads (ticket_id, thread_id) VALUES (?, ?)').run(ticketId, input.threadId)
      this.ledger.append({ kind: 'ticket.created', actor: 'owner:app', subject: ticketId, data: { class: input.class, policyRevision: revision, ...attach === null ? {} : { folder: attach } } })
      return ticketId
    })
  }

  /**
   * A folder named for work, as the path to attach: one another machine offered (`<machine>:<folder>`;
   * direct mode only where it offered write), else a path inside `attachRoots`.
   */
  private resolveFolder(folder: string, mode: 'direct' | 'copy' | undefined, attachRoots: readonly string[]): string {
    const remote = this.machines?.remoteFolder(folder) ?? null
    if (remote !== null) {
      if ('refused' in remote) throw new TicketRefused('bad-folder', remote.refused)
      if (mode === 'direct' && remote.access !== 'write') throw new TicketRefused('bad-folder', `${folder} is offered read-only: work there runs on a copy`)
      return remote.path
    }
    const checked = checkAttach(folder, attachRoots, this.forbidden)
    if ('refused' in checked) throw new TicketRefused('bad-folder', checked.refused)
    return checked.path
  }

  /**
   * A Ticket an `auto` rule opened from a Router decision: an `inferred` Mandate naming
   * the matched rules, the rule's scope and budget, the result to `deliverThreadId`. No ack: nobody
   * asked. Follow-ups on the source Thread reach its inbox. One per Trigger.
   */
  createForRule(input: {
    ruleIds: readonly string[], policyRevision: number, triggerId: string, envelopeId: string, sourceThreadId: string, deliverThreadId: string
    severity: 'next' | 'digest', class: 'quick' | 'task' | 'campaign', title: string, scope: string, wanted: string, budgetPct: number | null
    egressAllow: readonly string[]
  }): string {
    const { policy } = this.policy.current()
    return transaction(this.db, () => {
      const key = `trigger:${input.triggerId}`
      if (this.db.prepare('SELECT 1 FROM tickets WHERE idempotency_key = ?').get(key)) throw new TicketRefused('duplicate', 'this candidate already has a Ticket')
      const owner = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
      if (!owner) throw new TicketRefused('no-trigger', 'no owner to deliver to')
      const personId = String(owner.person_id)
      const now = this.now()
      const ticketId = uuidv7(now.getTime())
      const title = input.title.slice(0, 80)
      const ruleId = input.ruleIds[0]!
      const entryId = this.book.openForTicket({ personId, threadId: input.deliverThreadId, what: title, quote: input.wanted, envelopeId: input.envelopeId, ticketId })
      const minutes = input.class === 'quick' ? policy.tickets.quickMinutes : input.class === 'task' ? policy.tickets.taskMinutes : null
      const maxRounds = input.class === 'quick' ? 1 : input.class === 'task' ? policy.tickets.taskMaxRounds : policy.tickets.campaignMaxLegs
      this.db.prepare(`
        INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id,
          source_trigger_id, idempotency_key, budget_pct, budget_minutes, max_rounds, created_at)
        VALUES (?, ?, ?, 'rule', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ticketId, input.class, title, ruleId, input.deliverThreadId, personId, input.severity, entryId, input.triggerId, key,
        input.budgetPct, minutes, maxRounds, now.toISOString())
      this.insertMandate(ticketId, {
        strength: 'inferred', revision: input.policyRevision, scope: input.scope, sender: null, egressAllow: input.egressAllow, matchedRules: input.ruleIds,
      })
      this.insertCriteria(ticketId, 1, [{ text: title, quote: input.wanted }])
      this.db.prepare('INSERT INTO ticket_threads (ticket_id, thread_id) VALUES (?, ?)').run(ticketId, input.sourceThreadId)
      this.ledger.append({ kind: 'ticket.created', actor: 'router', subject: ticketId, data: { class: input.class, rules: input.ruleIds, trigger: input.triggerId, policyRevision: input.policyRevision } })
      return ticketId
    })
  }

  view(ticketId: string): TicketView {
    const row = this.db.prepare(`
      SELECT t.*, m.strength, m.policy_revision, m.scope, m.egress_allow FROM tickets t JOIN mandates m ON m.ticket_id = t.ticket_id
      WHERE t.ticket_id = ?
    `).get(ticketId)
    if (!row) throw new TicketRefused('no-ticket', `no Ticket ${ticketId}`)
    const { stage, reason } = this.stage(ticketId)
    const rev = Number(this.db.prepare('SELECT MAX(rev) AS rev FROM ticket_criteria WHERE ticket_id = ?').get(ticketId)!.rev)
    const criteria = this.db.prepare('SELECT text, quote FROM ticket_criteria WHERE ticket_id = ? AND rev = ? ORDER BY idx').all(ticketId, rev)
    const last = this.db.prepare('SELECT status, summary, at FROM leg_reports WHERE ticket_id = ? ORDER BY rowid DESC LIMIT 1').get(ticketId)
    return TicketViewSchema.parse({
      ticketId,
      class: row.class,
      // Alerts and results quote the title to people; the Mandate's scope keeps the real address for the worker.
      title: withoutLocalLinks(String(row.title)),
      stage,
      reason,
      threadId: row.thread_id,
      entryId: row.entry_id,
      requester: { kind: row.requester_kind, id: row.requester_id },
      mandate: { strength: row.strength, policyRevision: Number(row.policy_revision), scope: row.scope, egressAllow: JSON.parse(String(row.egress_allow)) },
      contractRev: rev,
      criteria: criteria.map(c => ({ text: String(c.text), quote: c.quote === null ? null : String(c.quote) })),
      budgetPct: row.budget_pct === null ? null : Number(row.budget_pct),
      minutes: row.budget_minutes === null ? null : Number(row.budget_minutes),
      maxRounds: Number(row.max_rounds),
      legs: Number(this.db.prepare('SELECT COUNT(*) AS n FROM legs WHERE ticket_id = ?').get(ticketId)!.n),
      unseenNotes: this.unseen(ticketId).length,
      lastReport: last ? { status: last.status, summary: last.summary, at: last.at } : null,
      workspace: {
        name: workspaceName({ ticketId, title: String(row.title), createdAt: String(row.created_at) }),
        attached: row.attach_path === null ? null : String(row.attach_path),
        mode: row.attach_mode === null ? null : row.attach_mode,
        delivered: row.delivered === null ? null : String(row.delivered),
      },
      createdAt: row.created_at,
    })
  }

  /** Tickets for a Person (requester or recipient), newest first; `live` keeps only those still owning work. */
  list(filter: { personId?: string, live?: boolean, limit?: number } = {}): TicketView[] {
    const rows = this.db.prepare(`
      SELECT ticket_id FROM tickets
      WHERE (:person IS NULL OR requester_id = :person OR deliver_person_id = :person)
      ORDER BY created_at DESC LIMIT :limit
    `).all({ person: filter.personId ?? null, limit: filter.limit ?? 50 })
    const views = rows.map(r => this.view(String(r.ticket_id)))
    return filter.live ? views.filter(v => LIVE_STAGES.has(v.stage)) : views
  }

  /** Dashboard polls need neither the full mandate nor criteria, notes or workspace.
   * Keep event and report ordering identical to stage(), using three reads per page. */
  summaries(limit: number): TicketSummary[] {
    const rows = this.db.prepare(`
      SELECT t.ticket_id, t.title, t.class, t.requester_kind, t.requester_id, t.created_at,
        (SELECT COUNT(*) FROM legs WHERE ticket_id = t.ticket_id) AS legs,
        EXISTS (SELECT 1 FROM legs WHERE ticket_id = t.ticket_id AND ended_at IS NULL) AS running,
        t.ticket_id IN (SELECT ticket_id FROM questions WHERE state = 'open' AND ticket_id IS NOT NULL) AS asking,
        t.ticket_id IN (SELECT ticket_id FROM checks WHERE ended_at IS NULL) AS checking
      FROM tickets t ORDER BY t.created_at DESC LIMIT ?
    `).all(limit)
    if (!rows.length) return []
    const ids = JSON.stringify(rows.map(r => r.ticket_id))
    const events = Map.groupBy(this.db.prepare(`
      SELECT ticket_id, seq, kind, reason FROM ticket_events
      WHERE ticket_id IN (SELECT value FROM json_each(?)) ORDER BY seq
    `).all(ids), r => r.ticket_id)
    const reports = Map.groupBy(this.db.prepare(`
      SELECT ticket_id, status, summary, at, after_event_seq FROM leg_reports
      WHERE ticket_id IN (SELECT value FROM json_each(?)) ORDER BY rowid
    `).all(ids), r => r.ticket_id)
    const maxRestarts = this.policy.current().policy.tickets.maxRestarts
    const machines = this.machines
    return rows.map(row => {
      const ticketId = String(row.ticket_id)
      const history = reports.get(ticketId) ?? []
      const last = history.at(-1)
      const stage = deriveStage({
        events: (events.get(ticketId) ?? []).map(e => ({ seq: Number(e.seq), kind: String(e.kind), reason: e.reason === null ? null : String(e.reason) })),
        reports: history.map(r => ({ status: String(r.status), summary: String(r.summary), afterEventSeq: Number(r.after_event_seq) })),
        legRunning: row.running === 1, openQuestion: row.asking === 1, checking: row.checking === 1, maxRestarts,
        // Only otherwise queued work depends on machine availability.
        get siteOffline() { return machines?.offline(ticketId) ?? false },
        get siteAudit() { return machines?.auditBlocked?.(ticketId) ?? false },
      })
      return {
        ticketId, title: withoutLocalLinks(String(row.title)), class: row.class as TicketView['class'],
        requester: { kind: row.requester_kind as TicketView['requester']['kind'], id: String(row.requester_id) },
        createdAt: String(row.created_at), legs: Number(row.legs), ...stage,
        lastReport: last ? { status: last.status as NonNullable<TicketView['lastReport']>['status'], summary: String(last.summary), at: String(last.at) } : null,
      }
    })
  }

  stage(ticketId: string): DerivedStage {
    const events = this.db.prepare('SELECT seq, kind, reason FROM ticket_events WHERE ticket_id = ? ORDER BY seq').all(ticketId)
    const reports = this.db.prepare('SELECT status, summary, after_event_seq FROM leg_reports WHERE ticket_id = ? ORDER BY rowid').all(ticketId)
    return deriveStage({
      events: events.map(e => ({ seq: Number(e.seq), kind: String(e.kind), reason: e.reason === null ? null : String(e.reason) })),
      reports: reports.map(r => ({ status: String(r.status), summary: String(r.summary), afterEventSeq: Number(r.after_event_seq) })),
      legRunning: this.db.prepare('SELECT 1 FROM legs WHERE ticket_id = ? AND ended_at IS NULL').get(ticketId) !== undefined,
      openQuestion: this.db.prepare("SELECT 1 FROM questions WHERE ticket_id = ? AND state = 'open'").get(ticketId) !== undefined,
      checking: this.db.prepare('SELECT 1 FROM checks WHERE ticket_id = ? AND ended_at IS NULL').get(ticketId) !== undefined,
      maxRestarts: this.policy.current().policy.tickets.maxRestarts,
      siteOffline: this.machines?.offline(ticketId) ?? false,
      siteAudit: this.machines?.auditBlocked?.(ticketId) ?? false,
    })
  }

  /** Tickets subscribed to a Thread, newest first (the Router's read-only lookup). */
  onThread(threadId: string, limit: number): TicketView[] {
    return this.db.prepare(`
      SELECT t.ticket_id FROM ticket_threads s JOIN tickets t ON t.ticket_id = s.ticket_id WHERE s.thread_id = ? ORDER BY t.created_at DESC LIMIT ?
    `).all(threadId, limit).map(r => this.view(String(r.ticket_id)))
  }

  /** The Router may stop only a Ticket a rule opened; a person's Ticket is theirs. */
  stopForRouter(ticketId: string, reason: string): void {
    if (this.row(ticketId).requester_kind !== 'rule') throw new TicketRefused('not-yours', 'the Router can stop only Tickets a rule opened')
    this.stop(ticketId, 'router', reason)
  }

  /** The newest Ticket still owning this Thread (gate rows 3, 4, 6), or null. */
  liveOnThread(threadId: string): string | null {
    const rows = this.db.prepare(`
      SELECT t.ticket_id FROM ticket_threads s JOIN tickets t ON t.ticket_id = s.ticket_id
      WHERE s.thread_id = ? ORDER BY t.created_at DESC LIMIT 20
    `).all(threadId)
    for (const row of rows) {
      const ticketId = String(row.ticket_id)
      if (LIVE_STAGES.has(this.stage(ticketId).stage)) return ticketId
    }
    return null
  }

  /**
   * A note for the Ticket's next leg: no Eval and no new authority. A note from the
   * requester resumes a parked Ticket (after revalidation) and reopens a delivered one.
   */
  note(ticketId: string, input: { actor: string, text: string, sourceTriggerId?: string, fromPersonId?: string }): string {
    return transaction(this.db, () => {
      const ticket = this.row(ticketId)
      const { stage } = this.stage(ticketId)
      if (stage === 'stopped' || stage === 'failed') throw new TicketRefused('ended', `Ticket ${ticketId} is ${stage}`)
      const noteId = this.book.inboxNote(String(ticket.entry_id), input.actor, input.text, input.sourceTriggerId ?? null)
      const fromRequester = input.fromPersonId !== undefined && input.fromPersonId === ticket.requester_id
      if (fromRequester && (stage === 'parked' || stage === 'ready' || stage === 'waiting-person')) this.resume(ticketId, input.actor)
      return noteId
    })
  }

  unseen(ticketId: string): InboxNote[] {
    const ticket = this.row(ticketId)
    return this.db.prepare('SELECT note_id, actor, text, at FROM book_inbox WHERE entry_id = ? AND seen_at IS NULL ORDER BY at, note_id')
      .all(String(ticket.entry_id))
      .map(n => ({ noteId: String(n.note_id), actor: String(n.actor), text: String(n.text), at: String(n.at) }))
  }

  /** The leg's handoff acknowledged these notes; only then are they seen. */
  markSeen(ticketId: string, noteIds: readonly string[]): number {
    const ticket = this.row(ticketId)
    let seen = 0
    for (const noteId of noteIds) {
      seen += Number(this.db.prepare('UPDATE book_inbox SET seen_at = ? WHERE note_id = ? AND entry_id = ? AND seen_at IS NULL')
        .run(this.now().toISOString(), noteId, String(ticket.entry_id)).changes)
    }
    return seen
  }

  /** The requester or the owner withdraws the Mandate; the Ticket can never run again. */
  stop(ticketId: string, actor: string, reason: string): void {
    transaction(this.db, () => {
      const ticket = this.row(ticketId)
      const { stage } = this.stage(ticketId)
      if (stage === 'stopped') return
      this.event(ticketId, 'stop', reason, actor)
      // A stopped Ticket asks nothing: an open question of it would take the owner's next message as its answer.
      const at = this.now().toISOString()
      for (const q of this.db.prepare("SELECT question_id FROM questions WHERE ticket_id = ? AND state = 'open'").all(ticketId)) {
        this.db.prepare("UPDATE questions SET state = 'cancelled', closed_at = ? WHERE question_id = ? AND state = 'open'").run(at, String(q.question_id))
        this.ledger.append({ kind: 'question.cancelled', actor, subject: String(q.question_id) })
      }
      this.book.closeForTicket(String(ticket.entry_id), actor, `stopped: ${reason}`)
      this.ledger.append({ kind: 'ticket.stopped', actor, subject: ticketId, data: { reason } })
    })
  }

  /** The owner chose how the Ticket works on its attached folder; only once. */
  setFolderMode(ticketId: string, mode: 'direct' | 'copy', actor: string): boolean {
    return transaction(this.db, () => {
      const changed = this.db.prepare('UPDATE tickets SET attach_mode = ? WHERE ticket_id = ? AND attach_path IS NOT NULL AND attach_mode IS NULL').run(mode, ticketId).changes > 0
      if (changed) this.ledger.append({ kind: 'ticket.folder-mode', actor, subject: ticketId, data: { mode } })
      return changed
    })
  }

  park(ticketId: string, reason: string, actor: string): void {
    transaction(this.db, () => {
      this.row(ticketId)
      this.event(ticketId, 'park', reason, actor)
      this.ledger.append({ kind: 'ticket.parked', actor, subject: ticketId, data: { reason } })
    })
  }

  /**
   * Resume revalidates the Mandate: the requester must still be someone who can
   * request work. A failed revalidation revokes the Ticket for good.
   */
  resume(ticketId: string, actor: string): { resumed: true } | { revoked: string } {
    return transaction(this.db, () => {
      const ticket = this.row(ticketId)
      const { stage } = this.stage(ticketId)
      if (stage === 'stopped') throw new TicketRefused('ended', `Ticket ${ticketId} is stopped`)
      const problem = this.revalidate(ticket)
      if (problem !== null) {
        this.event(ticketId, 'revoked', problem, actor)
        this.book.closeForTicket(String(ticket.entry_id), actor, `revoked: ${problem}`)
        this.ledger.append({ kind: 'ticket.revoked', actor, subject: ticketId, data: { reason: problem } })
        return { revoked: problem }
      }
      this.event(ticketId, 'resume', null, actor)
      this.book.reopenForTicket(String(ticket.entry_id), actor)
      this.ledger.append({ kind: 'ticket.resumed', actor, subject: ticketId })
      return { resumed: true as const }
    })
  }

  startLeg(ticketId: string, sessionId: string): { legId: string, number: number } {
    return transaction(this.db, () => {
      this.row(ticketId)
      const number = Number(this.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM legs WHERE ticket_id = ?').get(ticketId)!.n)
      const legId = `${ticketId}:${number}`
      this.db.prepare('INSERT INTO legs (leg_id, ticket_id, number, session_id, started_at) VALUES (?, ?, ?, ?, ?)')
        .run(legId, ticketId, number, sessionId, this.now().toISOString())
      this.ledger.append({ kind: 'leg.started', actor: 'relay', subject: ticketId, data: { leg: number, sessionId } })
      return { legId, number }
    })
  }

  /** Stores the leg's report, durable before anyone acts on it, and ends the leg. */
  endLeg(legId: string, report: LegReportInput): void {
    transaction(this.db, () => {
      const leg = this.db.prepare('SELECT ticket_id, ended_at FROM legs WHERE leg_id = ?').get(legId)
      if (!leg) throw new TicketRefused('no-ticket', `no leg ${legId}`)
      if (leg.ended_at !== null) return
      const ticketId = String(leg.ticket_id)
      const now = this.now().toISOString()
      const afterEventSeq = Number(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM ticket_events').get()!.s)
      this.db.prepare(`
        INSERT INTO leg_reports (leg_id, ticket_id, status, summary, evidence, next, blocker, human_action, unreadable, rounds, after_event_seq, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(legId, ticketId, report.status, report.summary.slice(0, 2000), JSON.stringify(report.evidence ?? []), JSON.stringify(report.next ?? []),
        report.blocker ?? null, report.humanAction ?? null, JSON.stringify(report.unreadable ?? []), report.rounds, afterEventSeq, now)
      this.db.prepare('UPDATE legs SET ended_at = ? WHERE leg_id = ?').run(now, legId)
      this.ledger.append({ kind: 'leg.ended', actor: 'relay', subject: ticketId, data: { leg: legId, status: report.status, rounds: report.rounds } })
    })
  }

  /** The result reached the outbox: the Ticket is `ready` and its Book loop closes. */
  delivered(ticketId: string, actor: string): void {
    transaction(this.db, () => {
      const ticket = this.row(ticketId)
      this.event(ticketId, 'delivered', null, actor)
      this.book.closeForTicket(String(ticket.entry_id), actor, 'result delivered')
    })
  }

  /**
   * `task` → `campaign`: the Ticket keeps its Mandate, criteria, budget and baton (the
   * task's progress log and last handoff are what the planner leg reads); its round cap becomes the
   * leg cap. `LegOutcomes` asks the owner first when the Ticket has no budget cap.
   */
  upgrade(ticketId: string, maxLegs: number, reason: string, actor: string): boolean {
    return transaction(this.db, () => {
      const changed = this.db.prepare("UPDATE tickets SET class = 'campaign', max_rounds = ? WHERE ticket_id = ? AND class = 'task'").run(maxLegs, ticketId).changes
      if (changed === 0) return false
      this.event(ticketId, 'notice', `upgraded to campaign: ${reason}`, actor)
      this.ledger.append({ kind: 'ticket.upgraded', actor, subject: ticketId, data: { to: 'campaign', reason, maxLegs } })
      return true
    })
  }

  /**
   * Rules changed in Policy revision `revision`: each live Ticket one of them opened gets one
   * notice. Returns the Tickets noticed.
   */
  noticeRuleChange(ruleIds: readonly string[], revision: number): string[] {
    const rows = this.db.prepare(`
      SELECT t.ticket_id, m.matched_rules FROM tickets t JOIN mandates m ON m.ticket_id = t.ticket_id WHERE t.requester_kind = 'rule'
    `).all()
    const noticed: string[] = []
    for (const row of rows) {
      const ticketId = String(row.ticket_id)
      const hit = (JSON.parse(String(row.matched_rules)) as string[]).filter(id => ruleIds.includes(id))
      if (hit.length === 0 || !LIVE_STAGES.has(this.stage(ticketId).stage)) continue
      this.notice(ticketId, `rule ${hit.join(', ')} changed in Policy revision ${revision}; this work continues under the rule it was granted`, 'kernel')
      noticed.push(ticketId)
    }
    return noticed
  }

  /** A Policy change while live gives a notice, never a cancellation. */
  notice(ticketId: string, text: string, actor: string): void {
    this.event(ticketId, 'notice', text, actor)
  }

  /** Only the requester, the recipient, or the owner may look at, message or stop a Ticket. */
  assertAccess(ticketId: string, personId: string): void {
    const ticket = this.row(ticketId)
    if (ticket.requester_id === personId || ticket.deliver_person_id === personId) return
    const person = this.db.prepare('SELECT class FROM persons WHERE person_id = ?').get(personId)
    if (person?.class !== 'owner') throw new TicketRefused('not-yours', `Ticket ${ticketId} is someone else's`)
  }

  private revalidate(ticket: Record<string, unknown>): string | null {
    if (ticket.requester_kind === 'routine') {
      const mandate = this.db.prepare('SELECT routine_revision FROM mandates WHERE ticket_id = ?').get(String(ticket.ticket_id))
      const routine = this.db.prepare('SELECT revision, enabled FROM routines WHERE routine_id = ?').get(String(ticket.requester_id))
      if (!routine || routine.enabled !== 1) return 'the routine was removed or disabled'
      if (Number(routine.revision) !== Number(mandate?.routine_revision)) return 'the routine changed since this run was granted'
      return null
    }
    if (ticket.requester_kind === 'rule') return this.revalidateRule(String(ticket.ticket_id))
    if (ticket.requester_kind !== 'person') return null
    const person = this.db.prepare('SELECT class FROM persons WHERE person_id = ?').get(String(ticket.requester_id))
    if (!person || !REQUESTERS.has(String(person.class))) return `the requester is now ${person ? String(person.class) : 'unknown'}`
    // Blocking moves an account to a blocked Person, so a requester with no account left is gone.
    if (!this.db.prepare('SELECT 1 FROM accounts WHERE person_id = ?').get(String(ticket.requester_id))) return 'the requester no longer has an account here'
    return null
  }

  /** A rule's Ticket resumes only while every matched rule is still `auto` and unchanged since the grant. */
  private revalidateRule(ticketId: string): string | null {
    const mandate = this.db.prepare('SELECT policy_revision, matched_rules FROM mandates WHERE ticket_id = ?').get(ticketId)!
    const granted = new Map(this.policy.get(Number(mandate.policy_revision)).policy.router.rules.map(r => [r.id, JSON.stringify(r)]))
    const current = new Map(this.policy.current().policy.router.rules.map(r => [r.id, r]))
    for (const id of JSON.parse(String(mandate.matched_rules)) as string[]) {
      const rule = current.get(id)
      if (!rule) return `the rule ${id} was removed`
      if (rule.mode !== 'auto') return `the rule ${id} is no longer in auto mode`
      if (JSON.stringify(rule) !== granted.get(id)) return `the rule ${id} changed since this Ticket was granted`
    }
    return null
  }

  private requesterTexts(personId: string, threadId: string, envelopeId: string, lookback: number): string[] {
    return this.db.prepare(`
      SELECT e.text FROM envelopes e JOIN accounts a ON a.account_id = e.account_id
      WHERE a.person_id = :person AND e.thread_id = :thread AND e.received_at <= (SELECT received_at FROM envelopes WHERE envelope_id = :envelope)
      ORDER BY e.received_at DESC LIMIT :lookback
    `).all({ person: personId, thread: threadId, envelope: envelopeId, lookback }).map(r => String(r.text))
  }

  private insertMandate(ticketId: string, m: {
    strength: string, revision: number, scope: string, sender: string | null, egressAllow: readonly string[], routine?: { id: string, revision: number }
    matchedRules?: readonly string[]
  }): void {
    this.db.prepare(`
      INSERT INTO mandates (ticket_id, strength, policy_revision, scope, sender_person_id, matched_rules, routine_id, routine_revision, egress_allow, granted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ticketId, m.strength, m.revision, m.scope, m.sender, JSON.stringify(m.matchedRules ?? []), m.routine?.id ?? null, m.routine?.revision ?? null,
      JSON.stringify(m.egressAllow), this.now().toISOString())
  }

  private insertCriteria(ticketId: string, rev: number, criteria: ReadonlyArray<{ text: string, quote: string | null }>): void {
    criteria.forEach((c, idx) => {
      this.db.prepare('INSERT INTO ticket_criteria (ticket_id, rev, idx, text, quote) VALUES (?, ?, ?, ?, ?)').run(ticketId, rev, idx, c.text, c.quote)
    })
  }

  private event(ticketId: string, kind: string, reason: string | null, actor: string): void {
    this.db.prepare('INSERT INTO ticket_events (ticket_id, kind, reason, actor, at) VALUES (?, ?, ?, ?, ?)').run(ticketId, kind, reason, actor, this.now().toISOString())
  }

  private row(ticketId: string): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM tickets WHERE ticket_id = ?').get(ticketId)
    if (!row) throw new TicketRefused('no-ticket', `no Ticket ${ticketId}`)
    return row as Record<string, unknown>
  }
}


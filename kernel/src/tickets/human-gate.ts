import type { DatabaseSync } from 'node:sqlite'
import type { BatonHandoff, Policy } from '@daemon/contract'
import type { Outbox } from '../gateway/outbox.ts'
import type { Questions } from '../gateway/questions.ts'
import { allowed } from '../hands/proxy.ts'
import type { Ledger } from '../ledger.ts'
import { fit } from './legs.ts'
import type { FolderMode, StandingAnswers } from './standing.ts'
import type { Tickets } from './tickets.ts'

/**
 * The human gate: when a leg is blocked, attention is spent cheapest first.
 * 1. Standing order: the routine behind the Ticket pre-authorised this action (`approve`).
 * 2. Reviewer (`os-reviewer`, code, no model): approves a `fetch` whose host the Mandate already
 *    allows. Anything else is not the reviewer's to grant.
 * 3. The person: one Ticket Question (approve/decline, or a free-text answer), the Ticket waits
 *    in `waiting-person` while the relay takes other ready work.
 * An approval by 1 or 2, or the person's answer, becomes an inbox note and resumes the Ticket: the
 * next leg reads it.
 */

export type GateDecision = 'standing-order' | 'reviewer' | 'person'

const FOLDER_DIRECT = 'folder-direct'
const FOLDER_COPY = 'folder-copy'
/** "Always": the answer, and a standing answer for the site. */
const FOLDER_ALWAYS = 'folder-always-'

export class HumanGate {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly tickets: Tickets
  private readonly questions: Questions
  private readonly outbox: Outbox
  private readonly paused: () => boolean
  private readonly standing: StandingAnswers | null
  /** The site name of a Ticket's attached folder. */
  private readonly siteOf: (ticketId: string) => string | null

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, tickets: Tickets, questions: Questions, outbox: Outbox, paused: () => boolean
    standing?: StandingAnswers, siteOf?: (ticketId: string) => string | null
  }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.tickets = deps.tickets
    this.questions = deps.questions
    this.outbox = deps.outbox
    this.paused = deps.paused
    this.standing = deps.standing ?? null
    this.siteOf = deps.siteOf ?? (() => null)
  }

  /** A leg ended `blocked`. Called inside `legs.end`'s transaction. */
  blocked(ticketId: string, leg: number, handoff: BatonHandoff | null, fallback: string, policy: Policy): GateDecision {
    const approval = handoff?.approval
    if (approval) {
      const by = this.standingOrder(ticketId, approval.action) ? 'standing-order' : this.reviewer(ticketId, approval) ? 'reviewer' : null
      if (by !== null) {
        this.tickets.note(ticketId, { actor: by === 'reviewer' ? 'os-reviewer' : 'standing-order', text: `Approved (${by}): ${approval.action} ${approval.target}.` })
        this.ledger.append({ kind: 'gate.approved', actor: by, subject: ticketId, data: { leg, action: approval.action, target: approval.target } })
        // Not parked: the Ticket stays queued and its next leg reads the approval.
        return by
      }
    }
    this.tickets.park(ticketId, 'waiting-person', 'relay')
    const view = this.tickets.view(ticketId)
    const answerer = view.requester.kind === 'person' ? view.requester.id : this.owner()
    const text = approval
      ? `"${view.title}" asks to ${approval.action} ${approval.target}.${handoff?.humanAction ? ` ${handoff.humanAction}` : ''} Allow it?`
      : handoff?.humanAction ?? fallback
    const ask = approval
      ? { kind: 'approval' as const, options: [{ id: 'approve', label: 'Allow' }, { id: 'decline', label: 'Don\'t' }], allowText: false }
      : { kind: 'question' as const, options: [{ id: 'go-on', label: 'Use your judgement' }], allowText: true }
    const opened = this.questions.open({
      ...ask, triggerId: '', text: fit(text, policy.gateway.wordCaps.question), timeoutSeconds: policy.tickets.questionHours * 3600,
      idempotencyKey: `question:ticket:${ticketId}:${leg}`, threadId: view.threadId,
    }, answerer)
    this.db.prepare('UPDATE questions SET ticket_id = ? WHERE question_id = ?').run(ticketId, opened.questionId)
    const { itemId } = this.outbox.enqueue({
      threadId: view.threadId, purpose: 'question', text: fit(text, policy.gateway.wordCaps.question), buttons: opened.buttons, ticketId, idempotencyKey: `question:ticket:${ticketId}:${leg}`,
    }, policy.gateway, this.paused())
    this.questions.linkOutboxItem(opened.questionId, itemId)
    return 'person'
  }

  /**
   * A Ticket on an owner folder with no mode yet: it waits, and the owner is asked whether the
   * worker works in the folder itself or on a copy. Called inside `tickets.create`'s transaction.
   */
  askFolder(ticketId: string, policy: Policy): void {
    const view = this.tickets.view(ticketId)
    if (view.workspace.attached === null || view.workspace.mode !== null) return
    const site = this.siteOf(ticketId)
    const standing = site === null ? null : this.standing?.folderMode(site) ?? null
    if (site !== null && standing !== null) {
      this.tickets.setFolderMode(ticketId, standing, 'standing')
      this.standing!.used(site, ticketId)
      return
    }
    const always = site === null ? null : this.standing?.offer(site) ?? null
    this.tickets.park(ticketId, 'waiting-person', 'kernel')
    const text = fit(`"${view.title}" uses ${view.workspace.attached}. Work in it directly (changes land in place), or on a copy (you get a branch or a patch back)?`, policy.gateway.wordCaps.question)
    const key = `question:folder:${ticketId}`
    const opened = this.questions.open({
      kind: 'question', triggerId: '', text, options: [
        { id: FOLDER_DIRECT, label: 'Work in it directly' }, { id: FOLDER_COPY, label: 'Work on a copy' },
        ...always === null ? [] : [{ id: `${FOLDER_ALWAYS}${always}`, label: `Always ${always === 'direct' ? 'directly' : 'on a copy'} for ${site}` }],
      ],
      allowText: false, timeoutSeconds: policy.tickets.questionHours * 3600, idempotencyKey: key, threadId: view.threadId,
    }, view.requester.id)
    this.db.prepare('UPDATE questions SET ticket_id = ? WHERE question_id = ?').run(ticketId, opened.questionId)
    const { itemId } = this.outbox.enqueue({ threadId: view.threadId, purpose: 'question', text, buttons: opened.buttons, ticketId, idempotencyKey: key }, policy.gateway, this.paused())
    this.questions.linkOutboxItem(opened.questionId, itemId)
  }

  /** A Ticket Question was answered: the answer is a note for the next leg, and the Ticket resumes. */
  answered(questionId: string): void {
    const q = this.db.prepare('SELECT ticket_id, kind, text, answer_option, answer_text, answerer_person_id FROM questions WHERE question_id = ?').get(questionId)
    if (!q || q.ticket_id === null) return
    const ticketId = String(q.ticket_id)
    const stage = this.tickets.stage(ticketId).stage
    if (stage === 'stopped' || stage === 'failed') return
    const actor = `person:${String(q.answerer_person_id)}`
    const option = q.answer_option === null ? '' : String(q.answer_option)
    if (option === FOLDER_DIRECT || option === FOLDER_COPY || option.startsWith(FOLDER_ALWAYS)) {
      const mode: FolderMode = option === FOLDER_DIRECT || option === `${FOLDER_ALWAYS}direct` ? 'direct' : 'copy'
      const site = this.siteOf(ticketId)
      if (site !== null && this.standing !== null) {
        this.standing.record(site, mode, questionId)
        if (option.startsWith(FOLDER_ALWAYS)) this.standing.store(site, mode, actor)
      }
      if (this.tickets.setFolderMode(ticketId, mode, actor)) this.tickets.resume(ticketId, actor)
      return
    }
    const note = q.answer_text !== null
      ? `Answer from the person: ${String(q.answer_text)}`
      : q.answer_option === 'approve' ? `Approved by the person: ${String(q.text)}`
        : q.answer_option === 'decline' ? `Declined by the person: do not do this; find another way or hand off blocked. (${String(q.text)})`
          : 'The person said: use your own judgement and go on.'
    this.tickets.note(ticketId, { actor, text: note.slice(0, 4000) })
    this.tickets.resume(ticketId, actor)
  }

  /** The routine behind a standing-order Mandate lists this action under `approve`. */
  private standingOrder(ticketId: string, action: string): boolean {
    const row = this.db.prepare(`
      SELECT r.spec FROM mandates m JOIN routines r ON r.routine_id = m.routine_id AND r.revision = m.routine_revision
      WHERE m.ticket_id = ? AND m.strength = 'standing-order' AND r.enabled = 1
    `).get(ticketId)
    if (!row) return false
    const spec = JSON.parse(String(row.spec)) as { approve?: string[] }
    return (spec.approve ?? []).includes(action)
  }

  /** `os-reviewer`: a `fetch` of a host the Mandate's egress allowance already covers. */
  private reviewer(ticketId: string, approval: NonNullable<BatonHandoff['approval']>): boolean {
    if (approval.action !== 'fetch') return false
    let url: URL
    try {
      url = new URL(approval.target)
    } catch {
      return false
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    return allowed(this.tickets.view(ticketId).mandate.egressAllow, url.hostname, port)
  }

  private owner(): string {
    return String(this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()!.person_id)
  }
}

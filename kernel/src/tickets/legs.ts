import type { DatabaseSync } from 'node:sqlite'
import type { BatonHandoff, Policy, Stage } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { OutboxRefused, withoutLocalLinks, wordCount } from '../gateway/outbox.ts'
import type { Outbox } from '../gateway/outbox.ts'
import type { Baton } from '../hands/baton.ts'
import type { Bearers } from '../hands/bearers.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Campaign } from './campaign.ts'
import type { Checks } from './checks.ts'
import type { HumanGate } from './human-gate.ts'
import type { ResultFiles } from './result-files.ts'
import type { LegReportInput, Tickets } from './tickets.ts'

/**
 * What happens when a leg ends, decided by the kernel from the worker's schema-checked
 * handoff, never from free text: the report is stored first, then its effect in the same
 * transaction. `done` → one `result`; `blocked` → the human gate (`human-gate.ts`); a `task`'s `continue` past the round cap → upgrade to
 * a campaign (or park when upgrades are off); three crashes in a row → `failed` and one
 * alert. A campaign's `done` never delivers by itself: it opens a check. The relay
 * only says how the leg ended.
 */

export type LegEnd = 'idle' | 'crashed' | 'budget' | 'timeout' | 'stopped' | 'interrupted' | 'stalled'

export interface LegEndInput {
  readonly legId: string
  readonly ended: LegEnd
  readonly rounds: number
  /** Why it crashed, from the relay (never shown to a person verbatim beyond the alert). */
  readonly error?: string
  /** Where an attached folder's result went after this leg. */
  readonly delivered?: string
  /** A digest of the work folder when the leg ended (HEAD and uncommitted changes). */
  readonly workMark?: string
}

export class LegOutcomes {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly tickets: Tickets
  private readonly baton: Baton
  private readonly bearers: Bearers
  private readonly outbox: Outbox
  private readonly campaign: Campaign
  private readonly checks: Checks
  private readonly gate: HumanGate
  private readonly paused: () => boolean
  private readonly alert: (key: string, text: string) => void
  private readonly resultFiles: (ticketId: string) => ResultFiles

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, tickets: Tickets, baton: Baton, bearers: Bearers, outbox: Outbox
    campaign: Campaign, checks: Checks, gate: HumanGate, paused: () => boolean, alert: (key: string, text: string) => void
    /** What a delivered Ticket made, attached to its result (default: nothing). */
    resultFiles?: (ticketId: string) => ResultFiles
  }) {
    this.resultFiles = deps.resultFiles ?? (() => ({ attachments: [], note: null }))
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.tickets = deps.tickets
    this.baton = deps.baton
    this.bearers = deps.bearers
    this.outbox = deps.outbox
    this.campaign = deps.campaign
    this.checks = deps.checks
    this.gate = deps.gate
    this.paused = deps.paused
    this.alert = deps.alert
  }

  /**
   * Queued Tickets, oldest first, while nothing is paused (the kill switch). A
   * campaign waits `cooldownSeconds` after its last leg. `explicit` marks a person's `quick`/`task`
   * request, which may use the reserved slot.
   */
  runnable(max: number): Array<{ ticketId: string, explicit: boolean }> {
    if (this.paused()) return []
    const cooldownMs = this.policy.current().policy.tickets.cooldownSeconds * 1000
    const rows = this.db.prepare(`
      SELECT t.ticket_id, t.class, t.requester_kind, (SELECT MAX(ended_at) FROM legs l WHERE l.ticket_id = t.ticket_id) AS last_end
      FROM tickets t ORDER BY t.created_at LIMIT 500
    `).all()
    const now = Date.now()
    return rows
      .filter(r => r.class !== 'campaign' || r.last_end === null || Date.parse(String(r.last_end)) + cooldownMs <= now)
      .filter(r => this.tickets.stage(String(r.ticket_id)).stage === 'queued')
      .slice(0, max)
      .map(r => ({ ticketId: String(r.ticket_id), explicit: r.class !== 'campaign' && r.requester_kind === 'person' }))
  }

  /** Legs the kernel thinks are running: after a host restart these are orphans. */
  openLegs(): Array<{ legId: string, ticketId: string }> {
    return this.db.prepare('SELECT leg_id, ticket_id FROM legs WHERE ended_at IS NULL').all()
      .map(r => ({ legId: String(r.leg_id), ticketId: String(r.ticket_id) }))
  }

  end(input: LegEndInput): { status: LegReportInput['status'], stage: Stage } {
    const { policy } = this.policy.current()
    return transaction(this.db, () => {
      const leg = this.db.prepare('SELECT ticket_id, number, ended_at FROM legs WHERE leg_id = ?').get(input.legId)
      if (!leg) throw new Error(`no leg ${input.legId}`)
      const ticketId = String(leg.ticket_id)
      const number = Number(leg.number)
      if (leg.ended_at !== null) return { status: 'crashed' as const, stage: this.tickets.stage(ticketId).stage }
      if (input.delivered !== undefined) this.db.prepare('UPDATE tickets SET delivered = ? WHERE ticket_id = ?').run(input.delivered, ticketId)
      const handoff = this.baton.handoffOf(ticketId, number)
      const report = reportOf(input, handoff)
      this.tickets.endLeg(input.legId, report)
      if (input.workMark !== undefined) this.db.prepare('UPDATE legs SET work_mark = ? WHERE leg_id = ?').run(input.workMark, input.legId)
      this.bearers.revoke(ticketId, number)
      if (handoff) this.tickets.markSeen(ticketId, handoff.inboxSeen)
      this.apply(ticketId, number, report, handoff, input, policy)
      return { status: report.status, stage: this.tickets.stage(ticketId).stage }
    })
  }

  private apply(ticketId: string, leg: number, report: LegReportInput, handoff: BatonHandoff | null, input: LegEndInput, policy: Policy): void {
    const view = this.tickets.view(ticketId)
    const send = (purpose: 'result' | 'question', text: string, key: string, files: ResultFiles['attachments'] = []) => {
      try {
        this.outbox.enqueue({ threadId: view.threadId, purpose, severity: purpose === 'result' && severityOf(this.db, ticketId) === 'digest' ? 'digest' : 'next', text: withoutLocalLinks(text), ticketId, idempotencyKey: key }, policy.gateway, this.paused(), files)
      } catch (error) {
        if (!(error instanceof OutboxRefused && error.code === 'duplicate')) throw error
      }
    }
    if (view.class === 'campaign' && (report.status === 'done' || report.status === 'continue')) {
      this.applyCampaign(ticketId, leg, report.status, view.legs, view.maxRounds, view.title, policy)
      return
    }
    switch (report.status) {
      case 'done': {
        const files = this.resultFiles(ticketId)
        send('result', fit(resultText(view.title, report.summary, report.unreadable ?? [], view.workspace.delivered ?? files.note), policy.gateway.wordCaps.result), `result:ticket:${ticketId}:leg:${leg}`, files.attachments)
        this.tickets.delivered(ticketId, 'relay')
        return
      }
      case 'blocked':
        this.gate.blocked(ticketId, leg, handoff, `"${view.title}" is blocked: ${report.blocker ?? report.summary}. How should I go on?`, policy)
        return
      case 'continue':
        if (this.upgrades(ticketId, leg, report.rounds, view, policy)) return
        if (report.rounds >= view.maxRounds) {
          this.tickets.park(ticketId, 'rounds', 'relay')
          this.alert(`alert:rounds:${ticketId}:${leg}`, `Paused "${view.title}": it used its ${view.maxRounds} rounds without finishing. Reply on its thread to let it continue.`)
        }
        return
      case 'budget':
        if (input.ended === 'timeout') {
          this.tickets.park(ticketId, 'budget-minutes', 'relay')
          this.alert(`alert:minutes:${ticketId}`, `Paused "${view.title}": it reached its time budget of ${view.minutes ?? '?'} minutes.`)
        }
        return
      case 'crashed':
      case 'stalled':
        if (this.tickets.stage(ticketId).stage === 'failed') {
          this.alert(`alert:failed:${ticketId}`, `"${view.title}" failed: ${policy.tickets.maxRestarts} attempts in a row crashed. Last error: ${(input.error ?? report.summary).slice(0, 160)}`)
          this.ledger.append({ kind: 'ticket.failed', actor: 'relay', subject: ticketId })
        }
        return
      case 'stopped':
      case 'interrupted':
        return
    }
  }

  /**
   * A `task` still saying `continue` at its round cap, or after a compaction reset, carries on as a
   * campaign: its next leg is the planner leg, over the same baton and work folder.
   */
  private upgrades(ticketId: string, leg: number, rounds: number, view: { class: string, maxRounds: number, title: string, budgetPct: number | null }, policy: Policy): boolean {
    if (view.class !== 'task' || !policy.tickets.upgradeTasks) return false
    const reason = rounds >= view.maxRounds
      ? `the task used its ${view.maxRounds} rounds with work left`
      : this.baton.compactions(ticketId, leg) >= policy.tickets.resetAfterCompactions
        ? `the task's context compacted ${policy.tickets.resetAfterCompactions} times in leg ${leg}`
        : null
    if (reason === null || !this.tickets.upgrade(ticketId, policy.tickets.campaignMaxLegs, reason, 'relay')) return false
    const size = `up to ${policy.tickets.campaignMaxLegs} legs of ${policy.tickets.legMinutes} minutes`
    if (view.budgetPct === null) {
      // Without a budget the upgrade is what makes the work unbounded, so the owner decides first.
      this.tickets.park(ticketId, 'upgrade', 'relay')
      this.alert(`alert:upgrade:${ticketId}`, `"${view.title}" needs more than a task (${reason}). It can go on as a larger job, ${size}, and it has no budget cap. Reply on its thread to let it continue.`)
    } else {
      this.alert(`alert:upgrade:${ticketId}`, `"${view.title}" needs more than a task (${reason}), so it continues as a larger job, ${size}, within its budget of ${view.budgetPct} weekly-%.`)
    }
    return true
  }

  /**
   * A planner leg that left a contract and at least one task opens the sign-off; a build leg that
   * says `done` opens the verdict. Otherwise the next leg runs, up to the leg cap, unless
   * the last `idleLegs` legs left the work folder exactly as they found it.
   */
  private applyCampaign(ticketId: string, leg: number, status: 'done' | 'continue', legs: number, maxLegs: number, title: string, policy: Policy): void {
    const contract = this.campaign.contract(ticketId)
    if (contract && !contract.signed && this.campaign.tasks(ticketId).length > 0) {
      this.checks.open(ticketId, 'signoff', leg)
      return
    }
    if (contract?.signed && status === 'done') {
      this.checks.open(ticketId, 'verdict', leg)
      return
    }
    const idle = policy.tickets.idleLegs
    if (this.idleFor(ticketId, idle)) {
      this.tickets.park(ticketId, 'no-progress', 'relay')
      this.alert(`alert:idle:${ticketId}:${leg}`, `Paused "${title}": its last ${idle} legs left the work folder exactly as they found it. Reply on its thread to let it continue.`)
      return
    }
    if (legs >= maxLegs) {
      this.tickets.park(ticketId, 'budget-legs', 'relay')
      this.alert(`alert:legs:${ticketId}:${leg}`, `Paused "${title}": it used its ${maxLegs} legs without finishing. Reply on its thread to let it continue.`)
    }
  }

  /**
   * The last `n` legs since the Ticket was last resumed each ended on the work folder the leg before
   * them ended on. A leg the relay could not read (no mark) breaks the run.
   */
  private idleFor(ticketId: string, n: number): boolean {
    const marks = this.db.prepare(`
      SELECT work_mark FROM legs WHERE ticket_id = ? AND started_at > COALESCE((SELECT MAX(at) FROM ticket_events WHERE ticket_id = ? AND kind = 'resume'), '')
      ORDER BY number DESC LIMIT ?
    `).all(ticketId, ticketId, n + 1).map(row => row.work_mark)
    return marks.length === n + 1 && marks.every(mark => mark !== null && mark === marks[0])
  }
}

function reportOf(input: LegEndInput, handoff: BatonHandoff | null): LegReportInput {
  const base = { rounds: input.rounds }
  if (input.ended === 'stopped') return { ...base, status: 'stopped', summary: 'stopped' }
  if (input.ended === 'interrupted') return { ...base, status: 'interrupted', summary: 'the host restarted during the leg' }
  if (input.ended === 'stalled') return { ...base, status: 'stalled', summary: `the watchdog stopped a silent leg: ${(input.error ?? 'no activity').slice(0, 500)}` }
  if (input.ended === 'budget') return { ...base, status: 'budget', summary: 'the model request was refused by the budget' }
  if (input.ended === 'timeout') return { ...base, status: 'budget', summary: 'the leg ran out of wall time' }
  if (input.ended === 'crashed' || !handoff) {
    return { ...base, status: 'crashed', summary: input.ended === 'crashed' ? `leg crashed: ${(input.error ?? 'unknown').slice(0, 500)}` : 'the leg ended without a handoff' }
  }
  return {
    ...base,
    status: handoff.status,
    summary: handoff.summary,
    evidence: handoff.evidence,
    next: handoff.next,
    ...handoff.blocker === undefined ? {} : { blocker: handoff.blocker },
    ...handoff.humanAction === undefined ? {} : { humanAction: handoff.humanAction },
    unreadable: handoff.unreadable,
  }
}

function severityOf(db: DatabaseSync, ticketId: string): string {
  return String(db.prepare('SELECT severity FROM tickets WHERE ticket_id = ?').get(ticketId)!.severity)
}

/** The result names what could not be read: an unreadable source is never a quiet day. */
export function resultText(title: string, summary: string, unreadable: readonly string[], delivered: string | null = null): string {
  const missing = unreadable.length === 0 ? '' : ` Could not read: ${unreadable.join(', ')}.`
  const result = delivered === null ? '' : ` Result: ${delivered}.`
  return `Done: ${title}. ${summary}${result}${missing}`
}

/** Trims to the word cap, keeping the end (where the result and unreadable sources are named) when it must cut. */
export function fit(text: string, cap: number): string {
  if (wordCount(text) <= cap) return text
  const resultAt = text.lastIndexOf(' Result: ')
  const missingAt = resultAt >= 0 ? resultAt : text.lastIndexOf(' Could not read:')
  const tail = missingAt >= 0 ? text.slice(missingAt) : ''
  const head = (missingAt >= 0 ? text.slice(0, missingAt) : text).trim().split(/\s+/)
  const room = Math.max(1, cap - wordCount(tail) - 1)
  return `${head.slice(0, room).join(' ')}…${tail}`
}

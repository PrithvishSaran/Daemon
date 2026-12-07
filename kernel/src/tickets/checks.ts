import type { DatabaseSync } from 'node:sqlite'
import { type CheckInput, type CheckerVerdict, CheckerVerdictSchema, type CodeRun, type Policy } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { OutboxRefused, withoutLocalLinks } from '../gateway/outbox.ts'
import type { Outbox } from '../gateway/outbox.ts'
import type { Bearers } from '../hands/bearers.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Campaign } from './campaign.ts'
import { type Judgement, judge } from './judge.ts'
import { fit, resultText } from './legs.ts'
import type { ResultFiles } from './result-files.ts'
import type { Tickets } from './tickets.ts'

/**
 * Checker runs as kernel records. A check is opened by a leg's outcome (a planner leg
 * that proposed a contract → `signoff`; a build leg that says `done` → `verdict`); while it is open
 * the Ticket's stage is `checking` and no leg runs. The relay runs it and reports code runs; the
 * kernel judges (`judge.ts`) and acts: sign the contract, deliver the result and mark tasks
 * passing, or turn findings into tasks and a note for the next leg.
 */

export interface OpenCheck {
  readonly checkId: string
  readonly ticketId: string
  readonly kind: 'signoff' | 'verdict'
}

/** Checker sessions in a row that end without a verdict before the Ticket parks. */
const MAX_CHECK_ERRORS = 3

export class CheckRefused extends Error {}

export class Checks {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly campaign: Campaign
  private readonly tickets: Tickets
  private readonly bearers: Bearers
  private readonly outbox: Outbox
  private readonly paused: () => boolean
  private readonly alert: (key: string, text: string) => void
  private readonly ownerThread: () => string | null
  private readonly resultFiles: (ticketId: string) => ResultFiles
  private readonly now: () => Date

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, campaign: Campaign, tickets: Tickets, bearers: Bearers, outbox: Outbox
    paused: () => boolean, alert: (key: string, text: string) => void, ownerThread: () => string | null, now: () => Date
    /** What a delivered Ticket made, attached to its result (default: nothing). */
    resultFiles?: (ticketId: string) => ResultFiles
  }) {
    this.resultFiles = deps.resultFiles ?? (() => ({ attachments: [], note: null }))
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.campaign = deps.campaign
    this.tickets = deps.tickets
    this.bearers = deps.bearers
    this.outbox = deps.outbox
    this.paused = deps.paused
    this.alert = deps.alert
    this.ownerThread = deps.ownerThread
    this.now = deps.now
  }

  /** At most one open check per Ticket. */
  open(ticketId: string, kind: OpenCheck['kind'], afterLeg: number): string | null {
    const contract = this.campaign.contract(ticketId)
    if (!contract) return null
    const existing = this.db.prepare('SELECT check_id FROM checks WHERE ticket_id = ? AND ended_at IS NULL').get(ticketId)
    if (existing) return String(existing.check_id)
    const now = this.now()
    const checkId = uuidv7(now.getTime())
    this.db.prepare('INSERT INTO checks (check_id, ticket_id, kind, after_leg, contract_rev, contract_sha256, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(checkId, ticketId, kind, afterLeg, contract.rev, contract.sha256, now.toISOString())
    this.ledger.append({ kind: 'check.opened', actor: 'kernel', subject: ticketId, data: { checkId, kind, contractRev: contract.rev } })
    return checkId
  }

  /** Open checks of Tickets that can still run, oldest first; none while the kill switch is on. */
  pending(): OpenCheck[] {
    if (this.paused()) return []
    return this.db.prepare('SELECT check_id, ticket_id, kind FROM checks WHERE ended_at IS NULL ORDER BY opened_at').all()
      .map(r => ({ checkId: String(r.check_id), ticketId: String(r.ticket_id), kind: String(r.kind) as OpenCheck['kind'] }))
      .filter(c => this.tickets.stage(c.ticketId).stage === 'checking')
  }

  /** The checker's narrow input (a fresh, narrow context) and its own bearer. */
  start(checkId: string): { input: CheckInput, bearer: string } {
    const row = this.row(checkId)
    const ticketId = String(row.ticket_id)
    const contract = this.campaign.contract(ticketId)
    if (!contract || contract.rev !== Number(row.contract_rev) || contract.sha256 !== String(row.contract_sha256)) throw new CheckRefused(`check ${checkId}: the contract changed since it opened`)
    const view = this.tickets.view(ticketId)
    this.db.prepare('UPDATE checks SET started_at = ?, verdict = NULL WHERE check_id = ?').run(this.now().toISOString(), checkId)
    const bearerLeg = Number(row.after_leg)
    return {
      input: {
        checkId, ticketId, kind: String(row.kind) as CheckInput['kind'], title: view.title, scope: view.mandate.scope, requesterCriteria: view.criteria,
        contract: { rev: contract.rev, sha256: contract.sha256, body: contract.body },
        tasks: this.campaign.tasks(ticketId).map(t => ({ taskId: t.taskId, title: t.title, evidence: [...t.evidence] })),
        bearerLeg,
      },
      bearer: this.bearers.mint(ticketId, bearerLeg, 'checker'),
    }
  }

  /** `checker_verdict` through the baton RPC: stored on the Ticket's open check, judged at completion. */
  storeVerdict(ticketId: string, input: unknown): { stored: true } | { error: string } {
    const parsed = CheckerVerdictSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.message }
    const changed = this.db.prepare('UPDATE checks SET verdict = ? WHERE ticket_id = ? AND ended_at IS NULL AND started_at IS NOT NULL').run(JSON.stringify(parsed.data), ticketId).changes
    return changed === 1 ? { stored: true } : { error: 'no check is running for this Ticket' }
  }

  ticketOf(checkId: string): string {
    return String(this.row(checkId).ticket_id)
  }

  verdict(checkId: string): CheckerVerdict | null {
    const row = this.row(checkId)
    return row.verdict === null ? null : CheckerVerdictSchema.parse(JSON.parse(String(row.verdict)))
  }

  complete(checkId: string, input: { head: string | null, code: readonly CodeRun[], reproductions: readonly CodeRun[], error?: string }): { result: 'pass' | 'fail' | 'error' } {
    const { policy } = this.policy.current()
    return transaction(this.db, () => {
      const row = this.row(checkId)
      if (row.ended_at !== null) return { result: String(row.result) as 'pass' | 'fail' | 'error' }
      const ticketId = String(row.ticket_id)
      const kind = String(row.kind) as OpenCheck['kind']
      this.bearers.revoke(ticketId, Number(row.after_leg))
      const verdict = row.verdict === null ? null : CheckerVerdictSchema.parse(JSON.parse(String(row.verdict)))
      if (input.error !== undefined || verdict === null) {
        this.end(checkId, input.head, 'error', { error: input.error ?? 'the checker ended without a verdict', code: input.code })
        this.afterError(ticketId, kind, Number(row.after_leg))
        return { result: 'error' as const }
      }
      const contract = this.campaign.contract(ticketId)!
      const judgement = judge({ kind, contract: contract.body, requesterCriteria: this.tickets.view(ticketId).criteria.length, verdict, code: input.code, reproductions: input.reproductions })
      this.end(checkId, input.head, judgement.result, { judgement, verdict, code: input.code, reproductions: input.reproductions })
      if (kind === 'signoff') this.afterSignoff(ticketId, checkId, judgement, String(row.contract_sha256), Number(row.contract_rev))
      else this.afterVerdict(ticketId, checkId, judgement, input.head, policy)
      return { result: judgement.result }
    })
  }

  private afterSignoff(ticketId: string, checkId: string, judgement: Judgement, sha256: string, rev: number): void {
    if (judgement.result === 'pass') {
      this.campaign.sign(ticketId, rev, sha256, checkId)
      this.ledger.append({ kind: 'contract.signed', actor: 'checker', subject: ticketId, data: { checkId, rev, sha256 } })
      return
    }
    const uncovered = judgement.uncovered.map(i => `requester criterion ${i} is not covered by any contract criterion`)
    this.tickets.note(ticketId, { actor: `checker:${checkId}`, text: `The checker did not sign the contract: ${[...uncovered, ...failures(judgement)].join('; ')}`.slice(0, 4000) })
  }

  private afterVerdict(ticketId: string, checkId: string, judgement: Judgement, head: string | null, policy: Policy): void {
    const view = this.tickets.view(ticketId)
    if (judgement.result === 'pass') {
      this.campaign.markPassing(ticketId, checkId)
      const summary = `${view.lastReport?.summary ?? ''} The checker passed all ${judgement.criteria.length} contract criteria.`.trim()
      const files = this.resultFiles(ticketId)
      this.send(view.threadId, 'result', view.ticketId, fit(resultText(view.title, summary, [], view.workspace.delivered ?? files.note), policy.gateway.wordCaps.result), `result:ticket:${ticketId}:check:${checkId}`, 'next', files.attachments)
      this.tickets.delivered(ticketId, 'checker')
      this.spotAudit(ticketId, checkId, view.title, policy)
      return
    }
    const failed = judgement.criteria.filter(c => c.result === 'fail')
    for (const c of failed) this.campaign.addTask(ticketId, view.legs, { title: `Fix ${c.criterion}: ${c.reason}`.slice(0, 200), priority: 1, criteria: [c.criterion] }, 'checker')
    this.tickets.note(ticketId, { actor: `checker:${checkId}`, text: `The checker failed the work: ${failures(judgement).join('; ')}`.slice(0, 4000) })
    const looping = failed.filter(c => this.failedBefore(ticketId, checkId, c.criterion, head) + 1 >= policy.tickets.checker.maxFailsPerCriterion)
    if (looping.length > 0) {
      this.tickets.park(ticketId, 'check-loop', 'checker')
      this.alert(`alert:check-loop:${ticketId}:${checkId}`, `Paused "${view.title}": the checker failed ${looping.map(c => c.criterion).join(', ')} again with no new commit. Reply on its thread to let it continue.`)
    }
  }

  /** Earlier failed verdicts on this criterion at the same commit: no new work between them (the looping guard). */
  private failedBefore(ticketId: string, checkId: string, criterion: string, head: string | null): number {
    return this.db.prepare("SELECT report FROM checks WHERE ticket_id = ? AND kind = 'verdict' AND result = 'fail' AND check_id != ? AND head IS ?").all(ticketId, checkId, head)
      .filter(r => (JSON.parse(String(r.report)) as { judgement: Judgement }).judgement.criteria.some(c => c.criterion === criterion && c.result === 'fail')).length
  }

  /** Every Nth passed campaign gets a digest line asking the owner to glance at it. */
  private spotAudit(ticketId: string, checkId: string, title: string, policy: Policy): void {
    const passed = Number(this.db.prepare("SELECT COUNT(DISTINCT ticket_id) AS n FROM checks WHERE kind = 'verdict' AND result = 'pass'").get()!.n)
    if (passed % policy.tickets.checker.spotAuditEvery !== 0) return
    const thread = this.ownerThread()
    if (thread === null) return
    this.db.prepare('UPDATE checks SET audit = 1 WHERE check_id = ?').run(checkId)
    this.send(thread, 'result', ticketId, `Spot check: the checker passed "${title}". Please glance at the result when you have a moment; it is the only human check on the checker.`, `audit:${ticketId}`, 'digest')
  }

  private afterError(ticketId: string, kind: OpenCheck['kind'], afterLeg: number): void {
    const recent = this.db.prepare('SELECT result FROM checks WHERE ticket_id = ? ORDER BY opened_at DESC LIMIT ?').all(ticketId, MAX_CHECK_ERRORS)
    if (recent.length === MAX_CHECK_ERRORS && recent.every(r => r.result === 'error')) {
      const view = this.tickets.view(ticketId)
      this.tickets.park(ticketId, 'checker-failed', 'checker')
      this.alert(`alert:checker:${ticketId}`, `Paused "${view.title}": the checker failed ${MAX_CHECK_ERRORS} times in a row without a verdict. Reply on its thread to try again.`)
      return
    }
    this.open(ticketId, kind, afterLeg)
  }

  private end(checkId: string, head: string | null, result: 'pass' | 'fail' | 'error', report: object): void {
    this.db.prepare('UPDATE checks SET ended_at = ?, head = ?, result = ?, report = ? WHERE check_id = ?').run(this.now().toISOString(), head, result, JSON.stringify(report), checkId)
    this.ledger.append({ kind: 'check.ended', actor: 'checker', subject: checkId, data: { result } })
  }

  private send(threadId: string, purpose: 'result', ticketId: string, text: string, key: string, severity: 'next' | 'digest', files: ResultFiles['attachments'] = []): void {
    try {
      this.outbox.enqueue({ threadId, purpose, severity, text: withoutLocalLinks(text), ticketId, idempotencyKey: key }, this.policy.current().policy.gateway, this.paused(), files)
    } catch (error) {
      if (!(error instanceof OutboxRefused && error.code === 'duplicate')) throw error
    }
  }

  private row(checkId: string): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM checks WHERE check_id = ?').get(checkId)
    if (!row) throw new CheckRefused(`no check ${checkId}`)
    return row as Record<string, unknown>
  }
}

function failures(judgement: Judgement): string[] {
  return judgement.criteria.filter(c => c.result === 'fail').map(c => `${c.criterion}: ${c.reason}`)
}

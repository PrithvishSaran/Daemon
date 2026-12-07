import type { DatabaseSync } from 'node:sqlite'
import { credits, weeklyPct } from '@daemon/budget'
import { learningSettings, type Policy, type Role } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Tickets } from '../tickets/tickets.ts'

/**
 * The budget meter. Every model request's usage becomes a spend record in
 * weekly-% (published credits × learned scale × weekly/primary). Admission runs before each
 * request: a Ticket over its cap is refused, parked, and the owner gets exactly one alert.
 * Caps are off by default (owner); with no cap nothing is ever refused.
 */

export interface UsageReport {
  readonly requestId: string
  readonly ticketId?: string
  readonly role: Role
  readonly model: string
  readonly input: number
  readonly cached: number
  readonly output: number
  readonly source: 'broker' | 'desk' | 'host'
  readonly estimatedInput?: number
}

export interface Estimate {
  readonly input: number
  readonly cached: number
  readonly output: number
}

export type Admission =
  | { readonly ok: true, readonly remainingPct: number | null }
  | { readonly ok: false, readonly reason: 'budget-pct' | 'daily-pct' | 'memory-pct' | 'learning-pct' | 'no-scale' | 'ended', readonly message: string }

export interface AdmissionScale {
  readonly scale: number | null
  /** No learned day inside the window: the newest recorded window is used instead. */
  readonly stale: boolean
  readonly throughDay: string | null
}

/** Calibration margins: assume a little less caching and a longer answer than recent steps showed. */
const CACHE_MARGIN = 0.9
const OUTPUT_MARGIN = 1.5
const MIN_OUTPUT_ESTIMATE = 256

/** Roles the daily cap never refuses: chat answers come first. */
const DAILY_EXEMPT: ReadonlySet<string> = new Set(['desk'])

/** Weekly-% for people: two decimals, or two significant digits when that would show 0.00. */
export function formatPct(pct: number): string {
  return pct === 0 || pct >= 0.01 ? pct.toFixed(2) : pct.toPrecision(2)
}

export function localDay(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

export class BudgetMeter {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly tickets: Tickets
  private readonly alert: (key: string, text: string) => void
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, tickets: Tickets, alert: (key: string, text: string) => void, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.tickets = deps.tickets
    this.alert = deps.alert
    this.now = deps.now
  }

  /** The conservative scale: the largest daily pooled scale in the trailing window. */
  admissionScale(policy: Policy = this.policy.current().policy): AdmissionScale {
    const today = localDay(this.now())
    const windowStart = localDay(new Date(this.now().getTime() - policy.quota.conservativeWindowDays * 86_400_000))
    const fresh = this.db.prepare("SELECT MAX(scale) AS scale, MAX(day) AS through FROM quota_scale WHERE model = '*' AND day >= ? AND day < ?").get(windowStart, today)
    if (fresh?.scale !== null && fresh?.scale !== undefined) return { scale: Number(fresh.scale), stale: false, throughDay: String(fresh.through) }
    const newest = this.db.prepare("SELECT MAX(day) AS day FROM quota_scale WHERE model = '*'").get()
    if (newest?.day === null || newest?.day === undefined) return { scale: null, stale: true, throughDay: null }
    const from = localDay(new Date(Date.parse(String(newest.day)) - policy.quota.conservativeWindowDays * 86_400_000))
    const stale = this.db.prepare("SELECT MAX(scale) AS scale FROM quota_scale WHERE model = '*' AND day > ?").get(from)
    return { scale: Number(stale!.scale), stale: true, throughDay: String(newest.day) }
  }

  /**
   * The next request's estimate from the Ticket's own recent steps. The broker only sees
   * the request body, so its guess is bytes / 4, all uncached, with a fixed answer length. A worker's
   * next request repeats the previous one as its prefix, so about that much is served from cache; the
   * last step's real/guessed input ratio corrects the body-size guess; the answer is a margin over the
   * longest recent one. Without history, the guess stands.
   */
  private calibrate(ticketId: string, estimate: Estimate): Estimate {
    const recent = this.db.prepare('SELECT input, cached, output, estimated_input FROM spend WHERE ticket_id = ? ORDER BY seq DESC LIMIT 5').all(ticketId)
    if (recent.length === 0) return estimate
    const last = recent[0]!
    const ratio = last.estimated_input === null ? 1 : Number(last.input) / Number(last.estimated_input)
    const input = Math.ceil(estimate.input * ratio)
    return {
      input,
      // A warm last step shows the real cached share; a cold one (nothing cached yet) cannot, so
      // assume its prompt becomes the next request's cached prefix.
      cached: Math.max(estimate.cached, Math.floor(CACHE_MARGIN * (Number(last.cached) > 0
        ? input * Number(last.cached) / Number(last.input)
        : Math.min(input, Number(last.input))))),
      output: Math.max(MIN_OUTPUT_ESTIMATE, Math.ceil(Math.max(...recent.map(r => Number(r.output))) * OUTPUT_MARGIN)),
    }
  }

  /** Weekly-% of a usage, or null when the model has no published price or no scale is learned. */
  toWeeklyPct(model: string, usage: Estimate, policy: Policy = this.policy.current().policy): { credits: number | null, pct: number | null, scale: number | null } {
    const price = policy.models[model]
    if (!price) return { credits: null, pct: null, scale: null }
    const c = credits(usage, price)
    const { scale } = this.admissionScale(policy)
    return { credits: c, pct: scale === null ? null : weeklyPct(c, scale, policy.quota.weeklyPerPrimary), scale }
  }

  /** Stores one request's usage (idempotent by request id); a Ticket now over its cap is parked. */
  record(report: UsageReport): { weeklyPct: number | null } {
    const { policy } = this.policy.current()
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM spend WHERE request_id = ?').get(report.requestId)) return { weeklyPct: null }
      const at = this.now()
      const { credits: c, pct, scale } = this.toWeeklyPct(report.model, report, policy)
      this.db.prepare(`
        INSERT INTO spend (request_id, at, day, ticket_id, role, model, input, cached, output, credits, weekly_pct, scale, source, estimated_input)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(report.requestId, at.toISOString(), localDay(at), report.ticketId ?? null, report.role, report.model,
        report.input, Math.min(report.cached, report.input), report.output, c, pct, scale, report.source, report.estimatedInput ?? null)
      if (report.ticketId !== undefined) {
        const cap = this.ticketCap(report.ticketId)
        if (cap !== null && this.ticketSpent(report.ticketId).pct >= cap) this.refuse(report.ticketId, 'budget-pct', cap)
      }
      return { weeklyPct: pct }
    })
  }

  /**
   * Before a model request: refuse when the spend so far plus this request's estimate would pass
   * a cap. A refused Ticket is parked with reason `budget-<kind>` and alerted once.
   */
  admit(input: { ticketId?: string, role: Role, model: string, estimate: Estimate }): Admission {
    const { policy } = this.policy.current()
    return transaction(this.db, () => {
      const next = this.toWeeklyPct(input.model, input.ticketId === undefined ? input.estimate : this.calibrate(input.ticketId, input.estimate), policy)
      if (input.ticketId !== undefined) {
        const { stage } = this.tickets.stage(input.ticketId)
        if (stage === 'stopped' || stage === 'failed') return { ok: false, reason: 'ended', message: `the Ticket is ${stage}` } as const
        if (stage === 'parked') return { ok: false, reason: 'budget-pct', message: 'the Ticket is parked' } as const
        const cap = this.ticketCap(input.ticketId)
        if (cap !== null) {
          if (next.pct === null) return this.refuse(input.ticketId, 'no-scale', cap)
          if (this.ticketSpent(input.ticketId).pct + next.pct > cap) return this.refuse(input.ticketId, 'budget-pct', cap)
        }
      }
      // Memory Level 1's own daily budget: refused quietly; memory falls back to Level 0 and `/memory` says why.
      const memoryCap = policy.caps.memoryDailyPct
      if (input.role === 'memory' && memoryCap !== null) {
        const spent = this.daySpent().byRole.memory?.pct ?? 0
        if (next.pct === null || spent + next.pct > memoryCap) {
          return { ok: false, reason: 'memory-pct', message: `memory spend today ${formatPct(spent)} weekly-% would pass its daily budget of ${memoryCap}` } as const
        }
      }
      // The learner's own daily budget: refused quietly; Consolidate stops for the night and says so.
      const learningCap = learningSettings(policy).capPct
      if (input.role === 'learner' && learningCap !== null) {
        const spent = this.daySpent().byRole.learner?.pct ?? 0
        if (next.pct === null || spent + next.pct > learningCap) {
          return { ok: false, reason: 'learning-pct', message: `learning spend today ${formatPct(spent)} weekly-% would pass its daily budget of ${learningCap}` } as const
        }
      }
      const daily = policy.caps.dailyGlobalPct
      if (daily !== null && !DAILY_EXEMPT.has(input.role)) {
        const spentToday = this.daySpent().pct
        if (next.pct === null || spentToday + next.pct > daily) {
          this.alert(`alert:budget:daily:${localDay(this.now())}`, `Background work is paused for today: it reached the daily cap of ${daily} weekly-% (spent ${formatPct(spentToday)}). Chat still works.`)
          if (input.ticketId !== undefined) this.park(input.ticketId, 'budget-daily')
          return { ok: false, reason: 'daily-pct', message: `today's spend ${spentToday.toFixed(3)} weekly-% would pass the daily cap ${daily}` } as const
        }
      }
      const cap = input.ticketId === undefined ? null : this.ticketCap(input.ticketId)
      return { ok: true, remainingPct: cap === null ? null : cap - this.ticketSpent(input.ticketId!).pct } as const
    })
  }

  ticketSpent(ticketId: string): { pct: number, credits: number, input: number, cached: number, output: number, requests: number } {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(weekly_pct), 0) AS pct, COALESCE(SUM(credits), 0) AS credits, COALESCE(SUM(input), 0) AS input,
        COALESCE(SUM(cached), 0) AS cached, COALESCE(SUM(output), 0) AS output, COUNT(*) AS requests
      FROM spend WHERE ticket_id = ?
    `).get(ticketId)!
    return { pct: Number(row.pct), credits: Number(row.credits), input: Number(row.input), cached: Number(row.cached), output: Number(row.output), requests: Number(row.requests) }
  }

  /** Today's spend, total and by role (uncached and cached input reported apart). */
  daySpent(day: string = localDay(this.now())): { pct: number, byRole: Record<string, { pct: number, input: number, cached: number, output: number }> } {
    const rows = this.db.prepare(`
      SELECT role, COALESCE(SUM(weekly_pct), 0) AS pct, SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output
      FROM spend WHERE day = ? GROUP BY role
    `).all(day)
    const byRole: Record<string, { pct: number, input: number, cached: number, output: number }> = {}
    for (const r of rows) byRole[String(r.role)] = { pct: Number(r.pct), input: Number(r.input), cached: Number(r.cached), output: Number(r.output) }
    return { pct: Object.values(byRole).reduce((sum, r) => sum + r.pct, 0), byRole }
  }

  private ticketCap(ticketId: string): number | null {
    const row = this.db.prepare('SELECT budget_pct FROM tickets WHERE ticket_id = ?').get(ticketId)
    return row?.budget_pct === null || row?.budget_pct === undefined ? null : Number(row.budget_pct)
  }

  private refuse(ticketId: string, kind: 'budget-pct' | 'no-scale', cap: number): Admission {
    const spent = this.ticketSpent(ticketId).pct
    const view = this.tickets.view(ticketId)
    if (view.stage !== 'parked') {
      this.park(ticketId, kind === 'no-scale' ? 'budget-no-scale' : 'budget-pct')
      // One alert per park: a resume with a raised cap may earn a new one, a retried request never does.
      const resumes = Number(this.db.prepare("SELECT COUNT(*) AS n FROM ticket_events WHERE ticket_id = ? AND kind = 'resume'").get(ticketId)!.n)
      const text = kind === 'no-scale'
        ? `Paused "${view.title}": it has a budget of ${cap} weekly-%, but its spend cannot be measured (no published price for the model, or no learned quota scale).`
        : `Paused "${view.title}": it reached its budget of ${cap} weekly-% (spent ${formatPct(spent)}). Nothing more runs until you raise it.`
      this.alert(`alert:budget:${ticketId}:${resumes}`, text)
    }
    return { ok: false, reason: kind, message: `Ticket budget ${cap} weekly-%, spent ${spent.toFixed(3)}` }
  }

  private park(ticketId: string, reason: string): void {
    if (this.tickets.stage(ticketId).stage === 'parked') return
    this.tickets.park(ticketId, reason, 'budget')
    this.ledger.append({ kind: 'budget.parked', actor: 'budget', subject: ticketId, data: { reason } })
  }
}

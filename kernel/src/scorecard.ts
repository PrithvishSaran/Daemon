import type { DatabaseSync } from 'node:sqlite'
import type { Ledger } from './ledger.ts'

/**
 * The scorecard and the friction log: every week, from records that already exist and
 * with no model call, is daemon doing better for this owner than it was? Rules of honesty,
 * enforced here: every rate is shown with its counts, a rate over fewer than five cases is shown as
 * counts only, and the comparison is this week against the median of the four before. The
 * scorecard informs the owner and nothing else.
 */

export interface Score {
  readonly week: string
  readonly from: string
  readonly to: string
  readonly delivered: Record<string, number>
  readonly firstPass: { readonly passed: number, readonly checked: number }
  readonly rework: number
  readonly questions: number
  readonly questionsSaved: number
  readonly messages: number
  readonly medianMinutes: number | null
  readonly medianPct: number | null
  readonly stops: Record<string, number>
  readonly friction: Array<{ readonly cls: string, readonly count: number, readonly legs: number }>
  readonly rules: Record<string, number>
  readonly notes: { readonly live: number, readonly retired: number }
  readonly legs: number
  readonly envErrors: number
  readonly incidents: { readonly opened: number, readonly closed: number, readonly longest: { readonly watch: string, readonly ms: number } | null, readonly failingNow: string[] }
  readonly spend: { readonly total: number, readonly byRole: Record<string, number> }
}

const DAY_MS = 86_400_000
const MIN_CASES = 5

export class Scorecard {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date
  private readonly digest: (text: string, key: string, buttons: ReadonlyArray<{ id: string, label: string }>) => void
  /** Whether the "Draft a fix" button may be offered (a site has `selfWork: true`). */
  private readonly selfWork: () => boolean

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, now: () => Date, selfWork?: () => boolean
    digest: (text: string, key: string, buttons: ReadonlyArray<{ id: string, label: string }>) => void
  }) {
    this.selfWork = deps.selfWork ?? (() => false)
    this.db = deps.db
    this.ledger = deps.ledger
    this.now = deps.now
    this.digest = deps.digest
  }

  /** The week that ended at the last Monday 00:00 UTC is stored once, with one digest line. */
  tick(enabled: boolean): void {
    const end = mondayOf(this.now())
    const week = isoWeek(new Date(end.getTime() - DAY_MS))
    if (this.db.prepare('SELECT 1 FROM scorecards WHERE week = ?').get(week)) return
    const score = this.compute(new Date(end.getTime() - 7 * DAY_MS), end)
    this.db.prepare('INSERT INTO scorecards (week, data, created_at) VALUES (?, ?, ?)').run(week, JSON.stringify(score), this.now().toISOString())
    this.ledger.append({ kind: 'scorecard.week', actor: 'kernel', subject: week })
    // A week in which nothing happened is stored but not reported.
    const quiet = Object.keys(score.delivered).length === 0 && score.incidents.opened === 0 && score.incidents.failingNow.length === 0 && score.spend.total === 0 && score.legs === 0
    if (!enabled || quiet) return
    const draft = this.selfWork() && score.friction[0] !== undefined ? [{ id: `w:${week}:draft`, label: 'Draft a fix' }] : []
    this.digest(weeklyReport(score, this.previous(week)), `scorecard:${week}`, draft)
  }

  compute(from: Date, to: Date): Score {
    const [f, t] = [from.toISOString(), to.toISOString()]
    const all = <T>(sql: string, ...params: Array<string | number>) => this.db.prepare(sql).all(f, t, ...params) as T[]
    const one = (sql: string, ...params: Array<string | number>) => Number(Object.values(this.db.prepare(sql).get(f, t, ...params) ?? { n: 0 })[0] ?? 0)

    const delivered = all<{ ticket_id: string, class: string, at: string, created_at: string }>(`
      SELECT e.ticket_id, t.class, MIN(e.at) AS at, t.created_at FROM ticket_events e JOIN tickets t ON t.ticket_id = e.ticket_id
      WHERE e.kind = 'delivered' AND e.at >= ? AND e.at < ? GROUP BY e.ticket_id`)
    const byClass: Record<string, number> = {}
    for (const d of delivered) byClass[d.class] = (byClass[d.class] ?? 0) + 1
    let passed = 0
    let checked = 0
    let rework = 0
    const minutes: number[] = []
    const pcts: number[] = []
    for (const d of delivered) {
      const checks = this.db.prepare('SELECT result FROM checks WHERE ticket_id = ? AND ended_at IS NOT NULL').all(d.ticket_id).map(r => String(r.result))
      if (checks.length > 0) {
        checked++
        if (!checks.includes('fail')) passed++
      }
      const after = new Date(Date.parse(d.at) + 2 * DAY_MS).toISOString()
      if (this.db.prepare("SELECT 1 FROM feedback WHERE ticket_id = ? AND value = 'down' AND at >= ? AND at < ?").get(d.ticket_id, d.at, after)) rework++
      minutes.push((Date.parse(d.at) - Date.parse(d.created_at)) / 60_000)
      const pct = this.db.prepare('SELECT SUM(weekly_pct) AS p FROM spend WHERE ticket_id = ?').get(d.ticket_id)?.p
      if (typeof pct === 'number') pcts.push(pct)
    }
    const stops: Record<string, number> = {}
    for (const r of all<{ kind: string, reason: string | null }>("SELECT kind, reason FROM ticket_events WHERE kind IN ('stop', 'park') AND at >= ? AND at < ?")) {
      const key = r.kind === 'stop' ? 'stopped' : `parked:${(r.reason ?? 'other').split(/[\s:]/)[0]}`
      stops[key] = (stops[key] ?? 0) + 1
    }
    const rules: Record<string, number> = {}
    for (const r of all<{ kind: string, n: number }>("SELECT kind, COUNT(*) AS n FROM rule_events WHERE at >= ? AND at < ? GROUP BY kind")) rules[r.kind] = Number(r.n)
    const legs = one('SELECT COUNT(*) AS n FROM legs WHERE started_at >= ? AND started_at < ?')
    const friction = this.friction(f, t)
    return {
      week: isoWeek(new Date(to.getTime() - DAY_MS)), from: f, to: t, delivered: byClass,
      firstPass: { passed, checked }, rework,
      questions: one('SELECT COUNT(*) AS n FROM questions WHERE ticket_id IS NOT NULL AND asked_at >= ? AND asked_at < ?'),
      questionsSaved: one("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'standing.used' AND at >= ? AND at < ?"),
      messages: one('SELECT COUNT(*) AS n FROM outbox_items WHERE created_at >= ? AND created_at < ?'),
      medianMinutes: median(minutes), medianPct: median(pcts), stops, friction, rules,
      notes: {
        live: Number(this.db.prepare("SELECT COUNT(*) AS n FROM site_facts WHERE status = 'active'").get()!.n),
        retired: one("SELECT COUNT(*) AS n FROM site_facts WHERE status = 'retired' AND retired_at >= ? AND retired_at < ?"),
      },
      legs,
      envErrors: one("SELECT COUNT(*) AS n FROM site_sightings WHERE kind IN ('limit', 'tool-missing') AND seen_at >= ? AND seen_at < ?"),
      incidents: this.incidents(f, t),
      spend: this.spend(f, t),
    }
  }

  private incidents(f: string, t: string): Score['incidents'] {
    const opened = Number(this.db.prepare("SELECT COUNT(*) AS n FROM incidents WHERE opened_at >= ? AND opened_at < ? AND watch_id NOT LIKE 'self-%'").get(f, t)!.n)
    const closed = this.db.prepare("SELECT watch_id, opened_at, closed_at FROM incidents WHERE closed_at >= ? AND closed_at < ? AND watch_id NOT LIKE 'self-%'").all(f, t)
    const longest = closed.map(r => ({ watch: String(r.watch_id), ms: Date.parse(String(r.closed_at)) - Date.parse(String(r.opened_at)) })).sort((a, b) => b.ms - a.ms)[0] ?? null
    const failingNow = this.db.prepare('SELECT watch_id FROM incidents WHERE closed_at IS NULL ORDER BY opened_at').all().map(r => String(r.watch_id))
    return { opened, closed: closed.length, longest, failingNow }
  }

  private spend(f: string, t: string): Score['spend'] {
    const byRole: Record<string, number> = {}
    for (const r of this.db.prepare('SELECT role, SUM(weekly_pct) AS p FROM spend WHERE at >= ? AND at < ? GROUP BY role').all(f, t)) byRole[String(r.role)] = Number(r.p ?? 0)
    return { total: Object.values(byRole).reduce((a, b) => a + b, 0), byRole }
  }

  /** The friction log: counts by class, from the ledger, sightings, parks and questions. */
  private friction(f: string, t: string): Score['friction'] {
    const rows: Array<{ cls: string, count: number, legs: number }> = []
    for (const r of this.db.prepare(`
      SELECT (CASE kind WHEN 'limit' THEN 'sandbox:' ELSE 'tool-missing:' END) || key AS cls, COUNT(*) AS n, COUNT(DISTINCT leg_id) AS legs
      FROM site_sightings WHERE kind IN ('limit', 'tool-missing') AND seen_at >= ? AND seen_at < ? GROUP BY cls`).all(f, t)) {
      rows.push({ cls: String(r.cls), count: Number(r.n), legs: Number(r.legs) })
    }
    const counted = (cls: string, sql: string) => {
      const n = Number(this.db.prepare(sql).get(f, t)!.n)
      if (n > 0) rows.push({ cls, count: n, legs: 0 })
    }
    counted('check-loop', "SELECT COUNT(*) AS n FROM ticket_events WHERE kind = 'park' AND reason LIKE '%check-loop%' AND at >= ? AND at < ?")
    counted('budget-stop', "SELECT COUNT(*) AS n FROM ticket_events WHERE kind = 'park' AND reason LIKE 'budget%' AND at >= ? AND at < ?")
    counted('question-expired', "SELECT COUNT(*) AS n FROM questions WHERE state = 'expired' AND closed_at >= ? AND closed_at < ?")
    counted('leg-crash', "SELECT COUNT(*) AS n FROM leg_reports r JOIN legs l ON l.leg_id = r.leg_id WHERE r.status = 'crashed' AND l.ended_at >= ? AND l.ended_at < ?")
    counted('g1-refused', "SELECT COUNT(*) AS n FROM ledger WHERE kind = 'learn.refused' AND at >= ? AND at < ?")
    return rows.sort((a, b) => b.count - a.count).slice(0, 8)
  }

  /** Up to four earlier weeks, newest first. */
  previous(week: string): Score[] {
    return this.db.prepare('SELECT data FROM scorecards WHERE week < ? ORDER BY week DESC LIMIT 4').all(week).map(r => JSON.parse(String(r.data)) as Score)
  }

  /** `/score`: this week so far, against the four weeks before. */
  render(): string {
    const end = this.now()
    const score = this.compute(new Date(end.getTime() - 7 * DAY_MS), end)
    return renderScore(score, this.previous(isoWeek(end)))
  }
}

export function renderScore(s: Score, before: readonly Score[]): string {
  const total = Object.values(s.delivered).reduce((a, b) => a + b, 0)
  const classes = Object.entries(s.delivered).map(([c, n]) => `${n} ${c}`).join(', ')
  const top = s.friction[0]
  const rules = Object.entries(s.rules).map(([k, n]) => `${n} ${k}`).join(', ')
  return [
    `Scorecard, last 7 days (no model used):`,
    `Work: ${total} delivered${classes ? ` (${classes})` : ''}; first pass ${rate(s.firstPass.passed, s.firstPass.checked)}; rework ${s.rework}.`,
    `Questions: ${s.questions} asked, ${s.questionsSaved} saved by standing answers. Messages: ${s.messages}.`,
    ...s.medianMinutes === null ? [] : [`Median request to result: ${Math.round(s.medianMinutes)} min${s.medianPct === null ? '' : `; ${s.medianPct.toFixed(3)} weekly-% per Ticket`}.`],
    `Environment errors per leg: ${s.legs === 0 ? 'no legs' : `${(s.envErrors / s.legs).toFixed(2)} (${s.envErrors} in ${s.legs} legs)`}${compare(s, before)}.`,
    `Learning: ${rules || 'no rule changes'}; ${s.notes.live} field notes live, ${s.notes.retired} retired.`,
    ...top ? [`Top friction: ${top.cls}, ${top.count} times${top.legs > 0 ? ` in ${top.legs} legs` : ''}.`] : [],
    ...Object.keys(s.stops).length > 0 ? [`Stops and parks: ${Object.entries(s.stops).map(([k, n]) => `${k} ${n}`).join(', ')}.`] : [],
  ].join('\n')
}

/** The weekly report: one digest item, composed by code, in the first digest of the week. */
export function weeklyReport(s: Score, before: readonly Score[]): string {
  const total = Object.values(s.delivered).reduce((a, b) => a + b, 0)
  const classes = Object.entries(s.delivered).map(([c, n]) => `${n} ${c}`).join(', ')
  const stopped = s.stops.stopped ?? 0
  const longest = s.incidents.longest === null ? '' : ` (longest ${duration(s.incidents.longest.ms)}: ${s.incidents.longest.watch})`
  const top = s.friction[0]
  const learned = ['kept', 'promoted', 'suspended'].map(k => `${s.rules[k] ?? 0} ${k}`).join(', ')
  const roles = Object.entries(s.spend.byRole).sort((a, b) => b[1] - a[1]).map(([r, p]) => `${r} ${p.toFixed(1)}`).join(', ')
  return [
    `Week ${s.week.slice(-3)} · daemon`,
    `Work: ${total} delivered${classes ? ` (${classes})` : ''}; first pass ${rate(s.firstPass.passed, s.firstPass.checked)}${stopped > 0 ? `; ${stopped} stopped` : ''}.`,
    `Incidents: ${s.incidents.opened} opened, ${s.incidents.closed} closed${longest}. Failing now: ${s.incidents.failingNow.join(', ') || 'none'}.`,
    `Learning: rules ${learned}; ${s.notes.live} field notes live.`,
    ...top ? [`Friction: ${top.cls}, ${top.count} times${top.legs > 0 ? ` in ${top.legs} legs` : ''}. Environment errors per leg ${s.legs === 0 ? 'n/a' : (s.envErrors / s.legs).toFixed(2)}${compare(s, before)}.`] : [],
    `Spend: ${s.spend.total.toFixed(1)} weekly-%${roles ? ` (${roles})` : ''}. Messages to you: ${s.messages}.`,
  ].join('\n')
}

function duration(ms: number): string {
  const m = Math.round(ms / 60_000)
  return m < 60 ? `${m} m` : `${Math.floor(m / 60)} h ${m % 60} m`
}

/** "7 of 9 (78%)", or counts only under five cases. */
export function rate(n: number, of: number): string {
  if (of === 0) return 'none checked'
  return of < MIN_CASES ? `${n} of ${of}` : `${n} of ${of} (${Math.round((100 * n) / of)}%)`
}

function compare(s: Score, before: readonly Score[]): string {
  const prior = before.filter(b => b.legs > 0).map(b => b.envErrors / b.legs)
  if (prior.length === 0 || s.legs === 0) return ''
  return `; the four weeks before: median ${median(prior)!.toFixed(2)}`
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function mondayOf(at: Date): Date {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS)
}

/** ISO week, `2026-W46`. */
export function isoWeek(at: Date): string {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7))
  const year = d.getUTCFullYear()
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7)
  return `${year}-W${String(week).padStart(2, '0')}`
}

import type { DatabaseSync } from 'node:sqlite'

/**
 * The drift monitor. Retention: older replays re-run weekly on the current library (a
 * replay run with no candidate); a pass rate lower than the previous week's by more than one replay
 * is an alarm, and the likely culprit is the newest admission between the two weeks, proposed for
 * rollback. Learning: the pass rate of the `without` arms on replays from the last 7 days, flat for
 * four weeks while admissions continue, is an alarm that the gates admit noise. Attention: outbound
 * messages per finished Ticket, rising by half week over week while the verdict pass rate does not
 * rise. Memory A/B is not measured yet: replays run without memory.
 */

export interface DriftAlarm {
  readonly curve: 'retention' | 'learning' | 'attention'
  readonly text: string
  /** The skill to roll back, when the alarm has a likely culprit. */
  readonly culprit: string | null
}

const WEEK = 7 * 86_400_000

export function driftAlarms(db: DatabaseSync, now: Date): DriftAlarm[] {
  return [retention(db, now), learning(db, now), attention(db, now)].filter((a): a is DriftAlarm => a !== null)
}

/** Replays due a retention run this week: not held out, older than a week, none run on them in the last 7 days. */
export function retentionDue(db: DatabaseSync, now: Date, max: number): string[] {
  const weekAgo = new Date(now.getTime() - WEEK).toISOString()
  return db.prepare(`
    SELECT replay_id FROM replays p WHERE holdout = 0 AND created_at < ?
      AND NOT EXISTS (SELECT 1 FROM replay_runs r WHERE r.replay_id = p.replay_id AND r.candidate_id IS NULL AND r.started_at >= ?)
    ORDER BY created_at LIMIT ?
  `).all(weekAgo, weekAgo, max).map(r => String(r.replay_id))
}

function weekRate(db: DatabaseSync, sql: string, from: Date, to: Date): { rate: number, n: number } | null {
  const rows = db.prepare(sql).all(from.toISOString(), to.toISOString())
  if (rows.length === 0) return null
  return { rate: rows.filter(r => r.passed === 1).length / rows.length, n: rows.length }
}

function retention(db: DatabaseSync, now: Date): DriftAlarm | null {
  const sql = 'SELECT passed FROM replay_runs WHERE candidate_id IS NULL AND passed IS NOT NULL AND started_at >= ? AND started_at < ?'
  const thisWeek = weekRate(db, sql, new Date(now.getTime() - WEEK), now)
  const lastWeek = weekRate(db, sql, new Date(now.getTime() - 2 * WEEK), new Date(now.getTime() - WEEK))
  if (!thisWeek || !lastWeek) return null
  if (lastWeek.rate - thisWeek.rate <= 1 / Math.max(thisWeek.n, lastWeek.n) + 1e-9) return null
  const culprit = db.prepare("SELECT skill FROM learn_entries WHERE kind = 'admit' AND rolled_back_by IS NULL AND at >= ? ORDER BY at DESC LIMIT 1")
    .get(new Date(now.getTime() - 2 * WEEK).toISOString())
  const skill = culprit ? String(culprit.skill) : null
  return {
    curve: 'retention', culprit: skill,
    text: `Retention dropped from ${pct(lastWeek.rate)} to ${pct(thisWeek.rate)} of older replays passing.${skill ? ` Likely culprit: ${skill}; send /skill rollback ${skill} to undo it.` : ''}`,
  }
}

function learning(db: DatabaseSync, now: Date): DriftAlarm | null {
  const rates: number[] = []
  for (let w = 0; w < 4; w++) {
    const to = new Date(now.getTime() - w * WEEK)
    const r = weekRate(db, "SELECT r.passed FROM replay_runs r JOIN replays p ON p.replay_id = r.replay_id WHERE r.arm = 'without' AND r.passed IS NOT NULL AND p.created_at >= ? AND p.created_at < ?", new Date(to.getTime() - WEEK), to)
    if (!r) return null
    rates.push(r.rate)
  }
  const admissions = Number(db.prepare("SELECT COUNT(*) AS n FROM learn_entries WHERE kind = 'admit' AND rolled_back_by IS NULL AND at >= ?").get(new Date(now.getTime() - 4 * WEEK).toISOString())!.n)
  if (admissions === 0 || Math.max(...rates) - Math.min(...rates) > 0.05) return null
  return { curve: 'learning', culprit: null, text: `Learning is flat at ${pct(rates[0]!)} for four weeks while ${admissions} skill(s) were admitted: the gates may be admitting noise.` }
}

function attention(db: DatabaseSync, now: Date): DriftAlarm | null {
  const week = (w: number) => {
    const to = new Date(now.getTime() - w * WEEK)
    const from = new Date(to.getTime() - WEEK)
    const tickets = db.prepare("SELECT DISTINCT ticket_id FROM ticket_events WHERE kind = 'delivered' AND at >= ? AND at < ?").all(from.toISOString(), to.toISOString()).map(r => String(r.ticket_id))
    if (tickets.length < 3) return null
    const marks = tickets.map(() => '?').join(', ')
    const messages = Number(db.prepare(`SELECT COUNT(*) AS n FROM outbox_items WHERE ticket_id IN (${marks})`).get(...tickets)!.n)
    const verdicts = db.prepare(`SELECT result FROM checks WHERE kind = 'verdict' AND ended_at IS NOT NULL AND ticket_id IN (${marks})`).all(...tickets)
    return { perTicket: messages / tickets.length, quality: verdicts.length === 0 ? null : verdicts.filter(v => v.result === 'pass').length / verdicts.length }
  }
  const now0 = week(0)
  const prev = week(1)
  if (!now0 || !prev || now0.perTicket < prev.perTicket * 1.5) return null
  if (now0.quality !== null && prev.quality !== null && now0.quality > prev.quality) return null
  return { curve: 'attention', culprit: null, text: `Messages per finished Ticket rose from ${prev.perTicket.toFixed(1)} to ${now0.perTicket.toFixed(1)} this week with no better results: review recent Desk and ritual changes.` }
}

function pct(rate: number): string {
  return `${Math.round(rate * 100)}%`
}

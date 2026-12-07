import type { DatabaseSync } from 'node:sqlite'
import type { Policy } from '@daemon/contract'

/**
 * The data gate for Evolve ("after 4+ weeks of learner data … only if
 * Consolidate's retention curve is stable"). Open only when Evolve is on, learning has run nightly
 * Consolidates with retention runs for `minLearningWeeks`, and the last night raised no retention
 * alarm. Every Evolve entry point asks this first.
 */
export function evolveGate(db: DatabaseSync, policy: Policy, now: Date): { open: true } | { open: false, reason: string } {
  if (!policy.evolve.enabled) return { open: false, reason: 'Evolve is off (Policy evolve.enabled)' }
  if (!policy.learner.enabled) return { open: false, reason: 'learning is off, so there is no learning data to build on' }
  const weeks = policy.evolve.minLearningWeeks
  const since = new Date(now.getTime() - weeks * 7 * 86_400_000)
  const first = db.prepare("SELECT MIN(opened_at) AS at FROM consolidate_runs WHERE state = 'done'").get()?.at
  if (first === null || first === undefined || String(first) > since.toISOString()) {
    return { open: false, reason: `learning has run for less than ${weeks} weeks (first Consolidate: ${first === null || first === undefined ? 'never' : String(first).slice(0, 10)})` }
  }
  const weeksWithRetention = Number(db.prepare(`
    SELECT COUNT(DISTINCT CAST((julianday(started_at) - julianday(?)) / 7 AS INTEGER)) AS n FROM replay_runs
    WHERE candidate_id IS NULL AND passed IS NOT NULL AND started_at >= ?
  `).get(since.toISOString(), since.toISOString())!.n)
  if (weeksWithRetention < weeks) return { open: false, reason: `retention runs in ${weeksWithRetention} of the last ${weeks} weeks; the curve is not established` }
  const alarms = db.prepare("SELECT value FROM kernel_state WHERE key = 'drift_alarms'").get()
  if (alarms && (JSON.parse(String(alarms.value)) as Array<{ curve: string }>).some(a => a.curve === 'retention')) {
    return { open: false, reason: 'the retention curve is not stable (an open retention alarm)' }
  }
  return { open: true }
}

/** Called by the clock: records each change of the gate (ledger `evolve.gate`), so the panel and the owner can see why Evolve waits. */
export function recordGate(db: DatabaseSync, policy: Policy, now: Date, append: (entry: { kind: string, actor: string, data: Record<string, unknown> }) => void): void {
  const gate = evolveGate(db, policy, now)
  const value = gate.open ? 'open' : gate.reason
  const previous = db.prepare("SELECT value FROM kernel_state WHERE key = 'evolve_gate'").get()?.value
  if (previous === value) return
  db.prepare("INSERT INTO kernel_state (key, value) VALUES ('evolve_gate', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(value)
  append({ kind: 'evolve.gate', actor: 'clock', data: { open: gate.open, ...gate.open ? {} : { reason: gate.reason } } })
}

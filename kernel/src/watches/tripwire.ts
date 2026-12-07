import type { DatabaseSync } from 'node:sqlite'
import type { EgressTripwire } from '@daemon/contract'
import { uuidv7 } from '../ids.ts'

/**
 * The egress tripwire's kernel half: a `probe_jobs` row of kind `egress` on this
 * install's machine, run by the relay as the worker principal, and its answer kept in `kernel_state`.
 * It only raises an alarm through the `boot-audit` self-watch; the firewall one-shot is the authority.
 */

const KEY = 'egress-tripwire'

export function requestTripwire(db: DatabaseSync, machineId: string, proxyPort: number, at: Date): void {
  const open = db.prepare("SELECT 1 FROM probe_jobs WHERE kind = 'egress' AND state IN ('queued', 'claimed')").get()
  if (open !== undefined) return
  db.prepare("INSERT INTO probe_jobs (job_id, site_id, kind, request, state, created_at) VALUES (?, ?, 'egress', ?, 'queued', ?)")
    .run(uuidv7(at.getTime()), machineId, JSON.stringify({ proxyPort }), at.toISOString())
}

/** Records an answer; true when the job was an `egress` one. */
export function completeTripwire(db: DatabaseSync, jobId: string, egress: EgressTripwire, at: Date): boolean {
  const job = db.prepare("SELECT 1 FROM probe_jobs WHERE job_id = ? AND kind = 'egress' AND state NOT IN ('done', 'failed')").get(jobId)
  if (job === undefined) return false
  db.prepare("UPDATE probe_jobs SET state = 'done', done_at = ? WHERE job_id = ?").run(at.toISOString(), jobId)
  db.prepare("INSERT INTO kernel_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(KEY, JSON.stringify({ ...egress, at: at.toISOString() }))
  return true
}

export function latestTripwire(db: DatabaseSync): EgressTripwire | null {
  const row = db.prepare('SELECT value FROM kernel_state WHERE key = ?').get(KEY)
  return row === undefined ? null : JSON.parse(String(row.value)) as EgressTripwire
}

/** The failures a tripwire answer names; empty when the hands world is shut in as it should be. */
export function tripwireFailures(answer: EgressTripwire): string[] {
  const out: string[] = []
  if (answer.direct === 'open') out.push('the worker principal reached an outside address directly')
  if (answer.dns === 'open') out.push('the worker principal resolved a host name itself')
  if (answer.proxy === 'down') out.push("the worker principal could not reach the kernel's proxy port")
  return out
}

import type { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Measured } from './probes.ts'

/**
 * The `host` and `quota-health` self-watches. `host` reads the supervisor's
 * `state.json` (it writes every restart of the last day); `quota-health` reads what the quota
 * learner stored (the meter falls back to a stale scale, and has no weekly-% without any). Neither can
 * be judged on an install without the part it watches, and says so.
 */

const DAY_MS = 86_400_000

interface SupervisorState { host?: { state?: string, restartedAt?: string[], recentRestarts?: number } | null }

export function measureHost(supervisorDir: string, perDay: number, now: Date): Measured {
  let state: SupervisorState
  try {
    state = JSON.parse(readFileSync(join(supervisorDir, 'state.json'), 'utf8')) as SupervisorState
  } catch {
    return { value: { ok: true, detail: 'not run by the supervisor' } }
  }
  const host = state.host
  if (host === undefined || host === null) return { value: { ok: true, detail: 'no host on this install' } }
  if (host.state === 'failed') return { value: { ok: false, detail: `the host gave up after ${String(host.recentRestarts ?? '?')} restarts in a row and is down` } }
  const day = (host.restartedAt ?? []).filter(at => now.getTime() - Date.parse(at) < DAY_MS).length
  return { value: { ok: day < perDay, detail: day === 0 ? 'no restart today' : `${day} restarts in the last 24 hours` } }
}

export function measureQuota(db: DatabaseSync, learner: boolean, windowDays: number, now: Date, startedAt: Date): Measured {
  if (!learner) return { value: { ok: true, detail: 'no quota learner on this install' } }
  const last = db.prepare("SELECT kind, at, data FROM ledger WHERE kind IN ('quota.scales', 'quota.failed') ORDER BY seq DESC LIMIT 1").get()
  if (last?.kind === 'quota.failed') {
    const error = String((JSON.parse(String(last.data)) as { error?: string }).error ?? '').slice(0, 120)
    return { value: { ok: false, detail: `the quota learner failed: ${error}` } }
  }
  const newest = db.prepare("SELECT MAX(day) AS day FROM quota_scale WHERE model = '*'").get()?.day
  if (newest === null || newest === undefined) {
    // The learner runs at boot; give its first run an hour before weekly-% counts as unknown.
    return now.getTime() - startedAt.getTime() < 3_600_000 ? { value: { ok: true, detail: 'learning the first scale' } } : { value: { ok: false, detail: 'no quota scale learned: weekly-% is unknown' } }
  }
  const age = Math.floor((now.getTime() - Date.parse(`${String(newest)}T00:00:00Z`)) / DAY_MS)
  return { value: { ok: age <= windowDays, detail: age <= windowDays ? `newest scale ${String(newest)}` : `the newest quota scale is from ${String(newest)} (${age} days old): weekly-% rests on a stale scale` } }
}

import { statSync, statfsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Measured } from './probes.ts'
import { measureHost, measureQuota } from './self-host.ts'

/**
 * daemon's self-watches: built in, always on, no file. As watches they open and close
 * incidents, so the weekly report can say how often each happened and for how long. `host` and
 * `quota-health` are in `self-host.ts`, `boot-audit` in `self-audit.ts`.
 */

export type SelfCheck = 'adapters' | 'outbox' | 'clock' | 'storage' | 'backup' | 'host' | 'quota-health' | 'boot-audit' | 'grant'

export const SELF_WATCHES = ([
  ['adapters', 'Chat platform connections', 2],
  ['outbox', 'Message sending', 1],
  ['clock', 'The kernel clock', 2],
  ['storage', 'Free space for daemon', 1],
  ['backup', 'The nightly backup', 1],
  ['host', 'The dsh host process', 1],
  ['quota-health', 'Quota measurement', 2],
  ['boot-audit', 'The hands boot audit', 1],
  ['grant', 'The model sign-in', 1, 'next'],
] as const).map(([self, title, failAfter, severity]) => ({
  id: `self-${self}`, title, self: self as SelfCheck, timing: { kind: 'every' as const, minutes: 5 }, failAfter, recoverAfter: 1,
  deliver: { severity: (severity ?? 'digest') as 'digest' | 'next' },
}))

const WAL_LIMIT = 512 * 1024 * 1024
const BACKUP_FRESH_MS = 26 * 3_600_000

export interface SelfDeps {
  readonly db: DatabaseSync
  readonly osHome: string
  readonly dbPath: string
  readonly now: () => Date
  readonly minGb: () => number
  readonly clockLive: () => boolean
  readonly adapters: () => ReadonlyArray<{ platform: string, state: string }>
  /** When the kernel started: the backup is owed only after it had a night to run. */
  readonly startedAt: Date
  readonly supervisorDir?: string
  readonly hostRestartsPerDay?: () => number
  /** Whether this install runs the quota learner, and its conservative window in days. */
  readonly quota?: { readonly learner: boolean, readonly windowDays: () => number }
  readonly bootAudit?: () => Measured
}

export function measureSelf(what: SelfCheck, deps: SelfDeps): Measured {
  const ok = (good: boolean, detail: string): Measured => ({ value: { ok: good, detail } })
  const now = deps.now()
  switch (what) {
    case 'adapters': {
      const down = deps.adapters().filter(a => a.state !== 'running').map(a => `${a.platform} ${a.state}`)
      return ok(down.length === 0, down.join(', ') || 'all running')
    }
    case 'outbox': {
      const failed = Number(deps.db.prepare("SELECT COUNT(*) AS n FROM outbox_items WHERE state = 'failed' AND created_at >= ?").get(new Date(now.getTime() - 86_400_000).toISOString())!.n)
      return ok(failed === 0, failed === 0 ? 'nothing failed' : `${failed} messages failed to send in the last day`)
    }
    case 'clock': return ok(deps.clockLive(), deps.clockLive() ? 'ticking' : 'not ticking')
    case 'storage': {
      const fs = statfsSync(deps.osHome)
      const freeGb = (fs.bavail * fs.bsize) / 1e9
      let wal = 0
      try {
        wal = statSync(`${deps.dbPath}-wal`).size
      } catch {
        // No WAL file is fine.
      }
      if (freeGb < deps.minGb()) return ok(false, `${freeGb.toFixed(1)} GB free`)
      return ok(wal < WAL_LIMIT, wal < WAL_LIMIT ? `${freeGb.toFixed(1)} GB free` : `the WAL file is ${Math.round(wal / 1e6)} MB`)
    }
    case 'host': return deps.supervisorDir === undefined ? ok(true, 'not run by the supervisor') : measureHost(deps.supervisorDir, deps.hostRestartsPerDay?.() ?? 5, now)
    case 'quota-health': return measureQuota(deps.db, deps.quota?.learner ?? false, deps.quota?.windowDays() ?? 7, now, deps.startedAt)
    case 'boot-audit': return deps.bootAudit?.() ?? ok(true, 'no boot audit on this install')
    case 'grant': {
      // The broker reports a refused sign-in and the first answer after one.
      const row = deps.db.prepare("SELECT value FROM kernel_state WHERE key = 'grant'").get()
      if (row === undefined) return ok(true, 'no refused model request')
      const { status } = JSON.parse(String(row.value)) as { status: number }
      return status === 401 || status === 403
        ? ok(false, `the model provider refused the sign-in (HTTP ${status}): sign in again in setup (Model route)`)
        : ok(true, 'the last model request was accepted')
    }
    case 'backup': {
      const last = deps.db.prepare('SELECT at, verify_result FROM backups ORDER BY at DESC LIMIT 1').get()
      if (last === undefined) {
        return now.getTime() - deps.startedAt.getTime() < BACKUP_FRESH_MS ? ok(true, 'no backup owed yet') : ok(false, 'no backup has been made')
      }
      if (last.verify_result !== null && last.verify_result !== 'ok') return ok(false, `the last verification said ${String(last.verify_result).slice(0, 80)}`)
      const age = now.getTime() - Date.parse(String(last.at))
      return ok(age < BACKUP_FRESH_MS, `the newest backup is ${Math.round(age / 3_600_000)} hours old`)
    }
  }
}

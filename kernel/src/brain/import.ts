import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Policy } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Applied } from './bundle.ts'
import { deployment, processTimeZone } from './deployment.ts'

/**
 * The kernel's half of an import, after the snapshot is in place and migrated: the
 * deployment moves to the bundle's epoch + 1, `backup.mirror` is reset (a path of the other machine),
 * and a report says what the owner must look at before `/resume`. The kernel starts paused.
 */
export function finishImport(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date }, applied: Applied): string {
  const { db, ledger, policy } = deps
  const before = deployment(db)
  const m = applied.manifest
  const epoch = (m.epoch ?? before.epoch) + 1
  const from = `${(m.deployment ?? before.deploymentId).slice(0, 8)}@${m.epoch ?? before.epoch}${applied.flags.takeover ? ' takeover' : ''}`
  db.prepare('UPDATE deployment SET deployment_id = ?, epoch = ?, sealed_at = NULL, sealed_for_epoch = NULL, time_zone = ?, imported_from = ? WHERE one = 1')
    .run(m.deployment ?? before.deploymentId, epoch, m.timeZone ?? before.timeZone, from)
  const current = policy.current()
  if (current.policy.backup.mirror !== null) policy.propose({ ...current.policy, backup: { ...current.policy.backup, mirror: null } }, 'kernel:import', 'the mirror is a path on the machine the state came from')
  ledger.append({ kind: 'brain.imported', actor: 'kernel', data: { epoch, from, takeover: applied.flags.takeover, aside: applied.asideDir } })
  const report = importReport(db, policy.current().policy)
  db.prepare("INSERT INTO kernel_state (key, value) VALUES ('import_report', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(report)
  return report
}

/** Why `/resume` must wait, or null: a moved brain in another time zone would shift every schedule. */
export function resumeBlocked(db: DatabaseSync): string | null {
  const d = deployment(db)
  if (d.importedFrom === null || d.timeZone === processTimeZone()) return null
  return `Not resumed: this state keeps time in ${d.timeZone} and this process runs in ${processTimeZone()}. Add TZ=${d.timeZone} to the service's environment and restart; every schedule would move otherwise.`
}

function importReport(db: DatabaseSync, policy: Policy): string {
  const missing = [...policy.tickets.attachRoots, ...policy.gateway.edits.editableRepos, ...policy.evolve.harnessRepo === null ? [] : [policy.evolve.harnessRepo]]
    .filter(p => !existsSync(p))
  const queued = db.prepare("SELECT t.platform AS platform, COUNT(*) AS n FROM outbox_items o JOIN threads t ON t.thread_id = o.thread_id WHERE o.state IN ('queued', 'held') GROUP BY t.platform").all()
  const zone = resumeBlocked(db)
  return [
    'Imported. daemon is paused until you send /resume (from the app or the panel).',
    missing.length > 0 ? `Paths in Policy that are not on this machine: ${missing.join(', ')}.` : 'Every path in Policy exists here.',
    'Chat platforms are off; connect them in Settings > Daemon or the panel. After a takeover, use new tokens.',
    queued.length > 0 ? `Messages waiting to go out: ${queued.map(q => `${String(q.n)} on ${String(q.platform)}`).join(', ')}; connect those platforms before /resume or they fail.` : 'No messages are waiting to go out.',
    ...zone === null ? [] : [zone],
  ].join('\n')
}

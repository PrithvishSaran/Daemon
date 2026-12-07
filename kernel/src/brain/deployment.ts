import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type DaemonPaths, loadInstall } from '@daemon/contract'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'

/**
 * The deployment's identity: one row with an id and an epoch, the fencing token
 * that counts how often this state changed machines. A seal is the kernel's own record that this copy
 * of the state was handed on; a kernel never starts on a sealed `os.db`, and never on an install
 * whose role is `site`.
 */

export interface Deployment {
  readonly deploymentId: string
  readonly epoch: number
  readonly sealedAt: string | null
  readonly sealedForEpoch: number | null
  readonly timeZone: string
  readonly importedFrom: string | null
}

/** Why this install may not run the kernel; `main.ts` exits with `KERNEL_EXIT_NOT_BRAIN`. */
export class NotBrainError extends Error {
  override readonly name = 'NotBrainError'
}

export function processTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** Refuses before anything is opened when `install.yaml` says this install lends its hands elsewhere. */
export function assertBrainRole(paths: DaemonPaths): void {
  const install = loadInstall(paths.installYaml)
  if (install.role === 'site') throw new NotBrainError(`this install is site "${install.site.name}" of ${install.site.brain}; its kernel does not run (daemon site leave makes it a brain again)`)
}

/** Both refusals, reading `os.db` read-only: for the entry point, before any adapter is built. */
export function assertMayRun(paths: DaemonPaths): void {
  assertBrainRole(paths)
  // A staged import replaces a sealed state at this start.
  if (!existsSync(paths.dbPath) || existsSync(join(paths.osHome, 'brain', 'staged', 'bundle', 'manifest.json'))) return
  const db = new DatabaseSync(paths.dbPath, { readOnly: true })
  try {
    const sealed = sealOf(db)
    if (sealed !== null) throw new NotBrainError(sealedMessage(sealed))
  } finally {
    db.close()
  }
}

export function sealedMessage(sealed: { sealedAt: string, epoch: number }): string {
  return `os.db was sealed at ${sealed.sealedAt}: this state was handed on to epoch ${sealed.epoch}; it is kept as history`
}

/** The seal of an `os.db` that may predate migration 0028 (then it has none). Read before migrating, so a sealed state is never changed. */
export function sealOf(db: DatabaseSync): { sealedAt: string, epoch: number } | null {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deployment'").get()
  if (table === undefined) return null
  const row = db.prepare('SELECT sealed_at, sealed_for_epoch FROM deployment WHERE one = 1').get()
  return row === undefined || row.sealed_at === null ? null : { sealedAt: String(row.sealed_at), epoch: Number(row.sealed_for_epoch) }
}

export function deployment(db: DatabaseSync): Deployment {
  const row = db.prepare('SELECT * FROM deployment WHERE one = 1').get()
  if (row === undefined) throw new Error('no deployment row; ensureDeployment runs at boot')
  return {
    deploymentId: String(row.deployment_id),
    epoch: Number(row.epoch),
    sealedAt: row.sealed_at === null ? null : String(row.sealed_at),
    sealedForEpoch: row.sealed_for_epoch === null ? null : Number(row.sealed_for_epoch),
    timeZone: String(row.time_zone),
    importedFrom: row.imported_from === null ? null : String(row.imported_from),
  }
}

/** The deployment row, created at epoch 1 with this process's time zone on the first boot after 0028. */
export function ensureDeployment(db: DatabaseSync, ledger: Ledger, now: Date): Deployment {
  const existing = db.prepare('SELECT 1 FROM deployment WHERE one = 1').get()
  if (existing === undefined) {
    const id = uuidv7(now.getTime())
    db.prepare('INSERT INTO deployment (one, deployment_id, epoch, time_zone, created_at) VALUES (1, ?, 1, ?, ?)').run(id, processTimeZone(), now.toISOString())
    ledger.append({ kind: 'brain.deployment', actor: 'kernel', subject: id, data: { epoch: 1, timeZone: processTimeZone() } })
  }
  return deployment(db)
}

/** Marks this state as handed on to `forEpoch`; the kernel will not start on it again. */
export function seal(db: DatabaseSync, ledger: Ledger, now: Date, forEpoch: number, reason: string): void {
  db.prepare('UPDATE deployment SET sealed_at = ?, sealed_for_epoch = ? WHERE one = 1 AND sealed_at IS NULL').run(now.toISOString(), forEpoch)
  ledger.append({ kind: 'brain.sealed', actor: 'kernel', data: { forEpoch, reason } })
}

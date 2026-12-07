import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DaemonPaths } from '@daemon/contract'
import { type Manifest, writeBundle } from './brain/bundle.ts'
import { uuidv7 } from './ids.ts'
import type { Ledger } from './ledger.ts'
import type { PolicyStore } from './policy/store.ts'

/**
 * Backups as a kernel job: plain code on the kernel clock, no model. Daily at
 * `backup.at`: a consistent snapshot of `os.db` (`VACUUM INTO`; the kernel is its only writer), the
 * owner's files (`os.yaml`, `gateway.yaml`, `owner.yaml`, `policy/`, `routines/`, `watches/`), a git
 * bundle of the skill library, and a manifest with sizes and sha256. Seven daily and four weekly
 * copies are kept; once a week the newest snapshot is opened read-only and integrity-checked.
 * Never included: the credential store, `kernel/rpc.key`, `panel/token`, worktrees, session logs.
 */

const KEEP_DAILY = 7
const KEEP_WEEKLY = 4
const VERIFY_EVERY_MS = 7 * 86_400_000

export class Backups {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly paths: DaemonPaths
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, paths: DaemonPaths, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.paths = deps.paths
    this.now = deps.now
  }

  get root(): string {
    return join(this.paths.osHome, 'backups')
  }

  tick(): void {
    const at = this.now()
    const day = localDay(at)
    const [h, m] = this.policy.current().policy.backup.at.split(':').map(Number) as [number, number]
    if (at.getHours() * 60 + at.getMinutes() >= h * 60 + m && !this.db.prepare('SELECT 1 FROM backups WHERE day = ?').get(day)) {
      try {
        this.run(day)
      } catch (error) {
        this.ledger.append({ kind: 'backup.failed', actor: 'kernel', data: { error: String(error).slice(0, 500) } })
        // Recorded as a failed verification so the `backup` self-watch fails.
        this.db.prepare("INSERT INTO backups (backup_id, day, path, bytes, manifest_sha, at, verify_result) VALUES (?, ?, '', 0, '', ?, ?)")
          .run(uuidv7(at.getTime()), day, at.toISOString(), `failed: ${String(error).slice(0, 200)}`)
      }
    }
    const last = this.db.prepare("SELECT backup_id, path, verified_at, at FROM backups WHERE path != '' ORDER BY at DESC LIMIT 1").get()
    const lastVerify = this.db.prepare('SELECT MAX(verified_at) AS v FROM backups').get()?.v
    if (last && last.verified_at === null && (lastVerify === null || lastVerify === undefined || at.getTime() - Date.parse(String(lastVerify)) >= VERIFY_EVERY_MS)) {
      this.verify(String(last.backup_id))
    }
  }

  /** One backup now; returns its folder. */
  run(day: string): string {
    const at = this.now()
    const dir = join(this.root, day)
    const text = writeBundle(this.db, this.paths, dir, { day, at: at.toISOString() })
    const manifest = (JSON.parse(text) as Manifest).files
    const bytes = manifest.reduce((n, f) => n + f.bytes, 0)
    const mirror = this.policy.current().policy.backup.mirror
    let mirrored = 0
    if (mirror !== null) {
      cpSync(dir, join(mirror, day), { recursive: true })
      mirrored = 1
    }
    this.db.prepare('INSERT INTO backups (backup_id, day, path, bytes, manifest_sha, mirrored, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(uuidv7(at.getTime()), day, dir, bytes, createHash('sha256').update(text).digest('hex'), mirrored, at.toISOString())
    this.ledger.append({ kind: 'backup.done', actor: 'kernel', data: { day, bytes, files: manifest.length, mirrored: mirrored === 1 } })
    this.prune()
    return dir
  }

  /** Opens the snapshot read-only and runs `PRAGMA integrity_check`. */
  verify(backupId: string): string {
    const row = this.db.prepare('SELECT path FROM backups WHERE backup_id = ?').get(backupId)
    let result: string
    try {
      const file = join(String(row!.path), 'os.db')
      const snapshot = new DatabaseSync(file, { readOnly: true })
      try {
        result = String(Object.values(snapshot.prepare('PRAGMA integrity_check').get()!)[0])
      } finally {
        snapshot.close()
      }
    } catch (error) {
      result = `could not open: ${String(error).slice(0, 200)}`
    }
    this.db.prepare('UPDATE backups SET verified_at = ?, verify_result = ? WHERE backup_id = ?').run(this.now().toISOString(), result, backupId)
    this.ledger.append({ kind: 'backup.verified', actor: 'kernel', subject: backupId, data: { result } })
    return result
  }

  /** Seven newest days, plus the newest of each of four earlier weeks; the rest are removed. */
  private prune(): void {
    if (!existsSync(this.root)) return
    const days = readdirSync(this.root).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse()
    const keep = new Set(days.slice(0, KEEP_DAILY))
    const weeks = new Set<string>()
    for (const day of days.slice(KEEP_DAILY)) {
      const week = weekOf(day)
      if (weeks.size < KEEP_WEEKLY && !weeks.has(week)) {
        weeks.add(week)
        keep.add(day)
      }
    }
    for (const day of days.filter(d => !keep.has(d))) {
      rmSync(join(this.root, day), { recursive: true, force: true })
      this.ledger.append({ kind: 'backup.pruned', actor: 'kernel', data: { day } })
    }
  }
}

function localDay(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
}

function weekOf(day: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10)
}

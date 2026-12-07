import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DaemonPaths } from '@daemon/contract'
import { parse, parseDocument } from 'yaml'

/**
 * A backup bundle, and moving the brain with one. The nightly backup and the
 * handover write the same bundle; a handover's manifest also says which deployment and epoch it
 * carries and that the source sealed itself first. `daemon brain import` only verifies and stages;
 * the kernel applies a staged bundle at its next start, so it stays the only writer of `os.db`.
 * Credentials never travel: the store, `rpc.key` and the panel token are never in a bundle.
 */

export const BUNDLE_FILES = ['os.yaml', 'gateway.yaml', 'owner.yaml'] as const
export const BUNDLE_DIRS = ['policy', 'routines', 'watches'] as const

export interface ManifestFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export interface Manifest {
  readonly day?: string
  readonly at: string
  readonly files: ManifestFile[]
  /** Set on a handover bundle. */
  readonly deployment?: string
  readonly epoch?: number
  readonly schema?: number
  readonly timeZone?: string
  readonly sealed?: boolean
}

/** Snapshot, owner files, library bundle, manifest. Returns the manifest's text. */
export function writeBundle(db: DatabaseSync, paths: DaemonPaths, dir: string, extra: Omit<Manifest, 'files' | 'at'> & { at: string }): string {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  db.exec(`VACUUM INTO '${join(dir, 'os.db').replaceAll("'", "''")}'`)
  for (const file of BUNDLE_FILES) {
    const from = join(paths.osHome, file)
    if (existsSync(from)) cpSync(from, join(dir, file))
  }
  for (const name of BUNDLE_DIRS) {
    const from = join(paths.osHome, name)
    if (existsSync(from)) cpSync(from, join(dir, name), { recursive: true, filter: src => !src.endsWith('.tmp') })
  }
  const library = join(paths.osHome, 'library')
  if (existsSync(join(library, '.git'))) execFileSync('git', ['-C', library, 'bundle', 'create', join(dir, 'library.bundle'), '--all'], { stdio: 'pipe', windowsHide: true })
  const files = listFiles(dir).map(path => fileEntry(dir, path))
  const text = `${JSON.stringify({ ...extra, files }, null, 2)}\n`
  writeFileSync(join(dir, 'manifest.json'), text)
  return text
}

export interface ImportFlags {
  readonly takeover: boolean
  readonly replace: boolean
}

export type Verified = { readonly ok: true, readonly manifest: Manifest, readonly schema: number } | { readonly ok: false, readonly refused: string }

/** Every check a bundle must pass; a refusal changes nothing. */
export function verifyBundle(dir: string, paths: DaemonPaths, migrations: number, flags: ImportFlags): Verified {
  const file = join(dir, 'manifest.json')
  if (!existsSync(file)) return { ok: false, refused: 'no manifest.json in that folder' }
  let manifest: Manifest
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as Manifest
  } catch {
    return { ok: false, refused: 'manifest.json is not valid JSON' }
  }
  const listed = new Map(manifest.files.map(f => [f.path, f]))
  const present = listFiles(dir).filter(p => relative(dir, p) !== 'manifest.json').map(p => relative(dir, p).replaceAll('\\', '/'))
  for (const path of present) {
    if (/(^|\/)(rpc\.key|token|credentials[^/]*|auth\.json)$/i.test(path)) return { ok: false, refused: `the bundle holds ${path}, which must never travel` }
    if (!listed.has(path)) return { ok: false, refused: `${path} is not in the manifest` }
  }
  for (const entry of manifest.files) {
    const path = join(dir, entry.path)
    if (!existsSync(path)) return { ok: false, refused: `${entry.path} is missing` }
    const actual = fileEntry(dir, path)
    if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) return { ok: false, refused: `${entry.path} differs from the manifest` }
  }
  if (!listed.has('os.db')) return { ok: false, refused: 'the bundle has no os.db' }
  let schema: number
  try {
    const snapshotFile = join(dir, 'os.db')
    const snapshot = new DatabaseSync(snapshotFile, { readOnly: true })
    try {
      const check = String(Object.values(snapshot.prepare('PRAGMA integrity_check').get()!)[0])
      if (check !== 'ok') return { ok: false, refused: `the snapshot fails its integrity check: ${check.slice(0, 120)}` }
      schema = Number(snapshot.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v ?? 0)
    } finally {
      snapshot.close()
    }
  } catch (error) {
    return { ok: false, refused: `the snapshot cannot be opened: ${String(error).slice(0, 120)}` }
  }
  if (schema > migrations) return { ok: false, refused: `the snapshot is schema v${schema} and this install knows v${migrations}: update this install first` }
  if (manifest.sealed !== true && !flags.takeover) return { ok: false, refused: 'the bundle is not sealed (not from /brain handover); a nightly backup needs --takeover' }
  if (existsSync(paths.dbPath) && !flags.replace) {
    const live = new DatabaseSync(paths.dbPath, { readOnly: true })
    try {
      const hasDeployment = live.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deployment'").get() !== undefined
      const row = hasDeployment ? live.prepare('SELECT deployment_id, sealed_at FROM deployment').get() : undefined
      if (row === undefined || row.sealed_at === null) return { ok: false, refused: 'this install has a live os.db of its own; add --replace to set it aside' }
    } finally {
      live.close()
    }
  }
  return { ok: true, manifest, schema }
}

export function stagedDir(paths: DaemonPaths): string {
  return join(paths.osHome, 'brain', 'staged')
}

/** Copies a verified bundle where the kernel finds it at its next start. */
export function stageBundle(dir: string, paths: DaemonPaths, flags: ImportFlags): string {
  const staged = stagedDir(paths)
  rmSync(staged, { recursive: true, force: true })
  mkdirSync(join(staged, '..'), { recursive: true })
  cpSync(dir, join(staged, 'bundle'), { recursive: true })
  writeFileSync(join(staged, 'flags.json'), JSON.stringify(flags))
  return staged
}

export interface Applied {
  readonly manifest: Manifest
  readonly flags: ImportFlags
  readonly asideDir: string
}

/**
 * Applies a staged bundle before `os.db` is opened: the current state is moved aside,
 * never deleted; the snapshot and the owner's files take its place; `os.yaml` keeps this install's
 * id and takes only the owner; `gateway.yaml` stays this install's, with every chat platform off,
 * and the bundle's is kept beside it. Null when nothing is staged.
 */
export function applyStaged(paths: DaemonPaths, now: Date): Applied | null {
  const staged = stagedDir(paths)
  const bundle = join(staged, 'bundle')
  if (!existsSync(join(bundle, 'manifest.json'))) return null
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8')) as Manifest
  const flags = JSON.parse(readFileSync(join(staged, 'flags.json'), 'utf8')) as ImportFlags
  const aside = join(paths.osHome, 'brain', `replaced-${now.toISOString().replace(/[:.]/g, '-')}`)
  mkdirSync(aside, { recursive: true })
  for (const name of ['os.db', 'os.db-wal', 'os.db-shm', 'owner.yaml', ...BUNDLE_DIRS, 'library']) {
    const from = join(paths.osHome, name)
    if (existsSync(from)) renameSync(from, join(aside, name))
  }
  cpSync(join(bundle, 'os.db'), paths.dbPath)
  if (existsSync(join(bundle, 'owner.yaml'))) cpSync(join(bundle, 'owner.yaml'), paths.ownerFile)
  for (const name of BUNDLE_DIRS) {
    if (existsSync(join(bundle, name))) cpSync(join(bundle, name), join(paths.osHome, name), { recursive: true })
  }
  if (existsSync(join(bundle, 'library.bundle'))) {
    execFileSync('git', ['clone', '--quiet', join(bundle, 'library.bundle'), join(paths.osHome, 'library')], { stdio: 'pipe', windowsHide: true })
  }
  if (existsSync(join(bundle, 'os.yaml')) && existsSync(paths.osYaml)) {
    const owner = (parse(readFileSync(join(bundle, 'os.yaml'), 'utf8')) as { ownerPersonId?: string | null }).ownerPersonId ?? null
    const doc = parseDocument(readFileSync(paths.osYaml, 'utf8'))
    doc.set('ownerPersonId', owner)
    writeFileSync(paths.osYaml, doc.toString())
  }
  if (existsSync(join(bundle, 'gateway.yaml'))) cpSync(join(bundle, 'gateway.yaml'), join(paths.osHome, 'gateway.imported.yaml'))
  platformsOff(join(paths.osHome, 'gateway.yaml'))
  rmSync(staged, { recursive: true, force: true })
  return { manifest, flags, asideDir: aside }
}

/** Every outside chat platform off in this install's own `gateway.yaml`; the panel's web chat stays. */
function platformsOff(file: string): void {
  if (!existsSync(file)) return
  const doc = parseDocument(readFileSync(file, 'utf8'))
  for (const platform of ['telegram', 'discord', 'slack', 'email', 'github']) {
    if (doc.hasIn([platform, 'enabled'])) doc.setIn([platform, 'enabled'], false)
  }
  writeFileSync(file, doc.toString())
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)])).sort()
}

function fileEntry(dir: string, path: string): ManifestFile {
  return { path: relative(dir, path).replaceAll('\\', '/'), bytes: statSync(path).size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
}


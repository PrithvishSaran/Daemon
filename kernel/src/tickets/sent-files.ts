import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { within } from './attach.ts'
import { TicketRefused } from './tickets.ts'

/**
 * Files sent with a request (a chat attachment, or a file uploaded in daemon's app), handed to the
 * Ticket's worker. Only files from those two stores qualify, never an arbitrary path: the Desk or
 * the app's agent names them, and neither may reach daemon's own state this way. At creation they
 * are copied aside (the stores are pruned); before the first leg they are copied into the work
 * folder the hands daemon made, so the worker owns the folder and finds the files in its cwd.
 */

export const MAX_SENT_FILES = 10

export interface SentFile {
  readonly path: string
  readonly name: string
  readonly bytes: number
}

export interface SentStores {
  /** Where chat attachments are saved (`<os>/received`). */
  readonly received: string
  /** dsh's upload store of daemon's app (`<DAEMON_HOME>/attachments`). */
  readonly uploads: string
}

/** The named files, each a plain file inside one of the stores, within the size cap; refused otherwise. */
export function checkSent(paths: readonly string[], stores: SentStores, maxMb: number): SentFile[] {
  if (paths.length > MAX_SENT_FILES) throw new TicketRefused('bad-files', `at most ${MAX_SENT_FILES} files go with one request`)
  const roots = [stores.received, stores.uploads].filter(r => existsSync(r)).map(r => realpathSync.native(r))
  const files = paths.map((path) => {
    if (!isAbsolute(path) || !existsSync(path) || lstatSync(path).isSymbolicLink() || !statSync(path).isFile()) {
      throw new TicketRefused('bad-files', `${path} is not a file that was sent (name the path given with the message)`)
    }
    const real = realpathSync.native(resolve(path))
    if (!roots.some(root => within(root, real))) throw new TicketRefused('bad-files', `${path} was not sent in a chat or uploaded in the app, so it cannot go with the work`)
    return { path: real, name: basename(real), bytes: statSync(real).size }
  })
  const total = files.reduce((n, f) => n + f.bytes, 0)
  if (total > maxMb * 1_048_576) throw new TicketRefused('bad-files', `the files come to ${Math.ceil(total / 1_048_576)} MB, more than Policy tickets.attachMaxMb (${maxMb})`)
  return files
}

/** Copies the files aside under `<sentDir>/<ticketId>`; two files of one name keep both. */
export function stageSent(sentDir: string, ticketId: string, files: readonly SentFile[]): string[] {
  const dir = join(sentDir, ticketId)
  mkdirSync(dir, { recursive: true })
  const names: string[] = []
  for (const file of files) {
    const name = uniqueName(file.name, names)
    copyFileSync(file.path, join(dir, name))
    names.push(name)
  }
  return names
}

/**
 * Puts a Ticket's staged files into its work folder, once: the staging folder is removed after.
 * Files and folders are made group-writable on POSIX, so the worker principal's inherited entry
 * is not masked away by a private source mode.
 */
export function placeSent(sentDir: string, ticketId: string, workDir: string): number {
  const dir = join(sentDir, ticketId)
  if (!existsSync(dir)) return 0
  if (!existsSync(workDir)) throw new Error(`the work folder ${workDir} does not exist yet`)
  const placed: Record<string, string> = {}
  for (const name of readdirSync(dir)) {
    const leaf = existsSync(join(workDir, name)) ? uniqueName(name, readdirSync(workDir)) : name
    const target = join(workDir, leaf)
    copyFileSync(join(dir, name), target)
    if (process.platform !== 'win32') chmodSync(target, 0o660)
    placed[leaf] = sha256(target)
  }
  // What was placed, so the result zip can leave out a sent file the work did not change.
  writeFileSync(`${dir}.json`, JSON.stringify(placed))
  // Rename first, so a crash between the copies and the removal never places the files twice.
  const done = `${dir}.placed`
  renameSync(dir, done)
  rmSync(done, { recursive: true, force: true })
  return Object.keys(placed).length
}

/** True for a file in the work folder's top level that is a sent file, unchanged. */
export function unchangedSent(sentDir: string, ticketId: string): (name: string, path: string) => boolean {
  const manifest = join(sentDir, `${ticketId}.json`)
  if (!existsSync(manifest)) return () => false
  const placed = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, string>
  return (name, path) => placed[name] !== undefined && sha256(path) === placed[name]
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Drops what is older than `days` under a store's top level: a chat file nobody handed to work, and
 * a staged set whose Ticket never ran here (stopped, or moved to another machine). Returns how many.
 */
export function pruneOlder(dir: string, days: number, now: Date): number {
  if (!existsSync(dir)) return 0
  const cutoff = now.getTime() - days * 86_400_000
  let removed = 0
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).mtimeMs >= cutoff) continue
    rmSync(path, { recursive: true, force: true })
    removed++
  }
  return removed
}

/** The worker's note: which files it has and where. */
export function sentNote(names: readonly string[], files: readonly SentFile[]): string {
  const list = names.map((name, i) => `${name} (${size(files[i]!.bytes)})`).join(', ')
  return `The requester sent ${names.length === 1 ? 'this file' : 'these files'} with the request; ${names.length === 1 ? 'it is' : 'they are'} in your working folder: ${list}.`
}

function uniqueName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let i = 2; ; i++) if (!taken.includes(`${stem}-${i}${ext}`)) return `${stem}-${i}${ext}`
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`
}

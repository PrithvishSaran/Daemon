import { execFileSync } from 'node:child_process'
import { closeSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { type HandsPaths, type HandsRequest, type LegObservation, WORK_BASE_REF, type WorkCommit } from '@daemon/contract'
import { legLogPath, observeSession, readLog } from '@daemon/site-probes'
import { HandsRefused } from './children.ts'

/**
 * A Ticket's work folder, made and read on the machine that runs the Ticket. The worker's cwd is always `tickets/<id>/work`; `sessions/<name>` is a junction
 * to it, so the owner finds it by name. An attached folder is used the way the owner chose:
 * - `direct`: `work` is a junction to the folder itself, and changes land in place;
 * - `copy`: `work` is an isolated copy (a clone without a remote for a git folder, a copy
 *   otherwise). After each leg `work-commit` commits what the worker left; the result is then pulled
 *   by the owner's side (the host on this machine, or the owner by hand on a remote site).
 * The brain never builds one of these paths: it passes back the string `work-prepare` returned.
 */

type Prepare = Extract<HandsRequest, { op: 'work-prepare' }>

export function workDir(paths: HandsPaths, ticketId: string): string {
  return join(paths.ticketsDir, ticketId, 'work')
}

export function prepareWork(paths: HandsPaths, request: Prepare): string {
  const work = workDir(paths, request.ticketId)
  const { attached, mode, name } = request.workspace
  if (attached !== null && !isAbsolute(attached)) throw new HandsRefused('bad-folder', `${attached} is not an absolute path`)
  if (attached !== null && mode === null) throw new HandsRefused('no-mode', 'the owner has not chosen how to use the attached folder yet')
  if (attached !== null && mode === 'direct') return linkDirect(paths, request, attached, work)
  // An attached copy that never reached its first commit was cut short: start it again.
  if (attached !== null && existsSync(work) && !existsSync(join(work, '.git'))) rmSync(work, { recursive: true, force: true })
  const fresh = !existsSync(work)
  mkdirSync(work, { recursive: true })
  linkSession(paths, name, work)
  if (attached !== null && fresh) copyIn(attached, work, request.maxMb)
  if (attached !== null || request.campaign) prepareWorktree(work, attached === null ? 'campaign start' : `attached ${attached}`)
  return work
}

/**
 * A campaign's worktree is a git repository: a fresh one for non-code work, with one
 * commit so every leg's work has a base to diff against.
 */
export function prepareWorktree(work: string, message = 'campaign start'): void {
  if (existsSync(join(work, '.git'))) return
  git(work, 'init', '--quiet', '--initial-branch=main')
  identify(work)
  git(work, 'add', '--all')
  git(work, 'commit', '--quiet', '--allow-empty', '-m', message)
  git(work, 'update-ref', WORK_BASE_REF, 'HEAD')
}

/** Commits what a copy-mode leg left. A folder that was no repository gets its whole change as a patch beside its session link. */
export function commitWork(paths: HandsPaths, request: Extract<HandsRequest, { op: 'work-commit' }>): WorkCommit | null {
  const work = workDir(paths, request.ticketId)
  const repository = isRepository(request.attached)
  // A leg that ended before its folder was ready has nothing to hand back.
  if (!existsSync(join(work, '.git'))) return null
  git(work, 'add', '--all')
  const dirty = git(work, 'status', '--porcelain').trim() !== ''
  if (dirty) git(work, 'commit', '--quiet', '-m', `leg ${request.leg}`)
  if (repository) return { repository, changed: dirty, patchFile: null }
  const patch = git(work, 'diff', '--binary', workBase(work), 'HEAD')
  if (patch.trim() === '') return { repository, changed: false, patchFile: null }
  const file = join(paths.sessionsDir, `${request.name}.patch`)
  mkdirSync(paths.sessionsDir, { recursive: true })
  writeFileSync(file, patch)
  return { repository, changed: true, patchFile: file }
}

export function observeWork(paths: HandsPaths, ticketId: string, dshSessionId: string): LegObservation {
  const path = legLogPath(paths.homesDir, ticketId, dshSessionId)
  return path === null ? { commands: [], limits: [], missing: [] } : observeSession(readLog(path))
}

/** One chunk of a leg's compressed session log, base64; an empty chunk past the end. */
export function logChunk(paths: HandsPaths, ticketId: string, dshSessionId: string, offset: number, max: number): { chunk: string, size: number } {
  const path = legLogPath(paths.homesDir, ticketId, dshSessionId)
  if (path === null) throw new HandsRefused('no-log', `no session log ${dshSessionId} for this Ticket`)
  // Only the chunk is read: a leg's log is fetched chunk by chunk, so reading it whole each time would be quadratic.
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const bytes = Buffer.alloc(Math.max(0, Math.min(max, size - offset)))
    const read = bytes.length === 0 ? 0 : readSync(fd, bytes, 0, bytes.length, offset)
    return { chunk: bytes.subarray(0, read).toString('base64'), size }
  } finally {
    closeSync(fd)
  }
}

/**
 * Direct mode: `work` is a junction to the owner's folder, so the worker's cwd stays inside its
 * Ticket folder for the hands daemon's check while the files are the owner's. Nothing is copied or
 * initialised there: work that needs git (a campaign) needs a git folder.
 */
function linkDirect(paths: HandsPaths, request: Prepare, attached: string, work: string): string {
  if (!existsSync(work)) {
    mkdirSync(join(work, '..'), { recursive: true })
    symlinkSync(attached, work, 'junction')
  }
  linkSession(paths, request.workspace.name, work)
  if (request.campaign && !isRepository(attached)) {
    throw new HandsRefused('not-a-repository', `a campaign works in a git repository, and ${attached} is not one: run git init there, or attach it as a copy`)
  }
  return work
}

function linkSession(paths: HandsPaths, name: string, work: string): void {
  const link = join(paths.sessionsDir, name)
  mkdirSync(paths.sessionsDir, { recursive: true })
  if (!existsSync(link)) symlinkSync(work, link, 'junction')
}

function copyIn(attached: string, work: string, maxMb: number): void {
  if (isRepository(attached)) {
    // A clone of the committed HEAD with its own objects (no hardlinks into the owner's folder) and
    // no remote, so nothing in the hands world can write back.
    cloneOwned(attached, work)
    git(work, 'remote', 'remove', 'origin')
    git(work, 'update-ref', WORK_BASE_REF, 'HEAD')
    identify(work)
    return
  }
  const mb = sizeOf(attached) / 1_048_576
  if (mb > maxMb) throw new HandsRefused('too-large', `${attached} is ${Math.ceil(mb)} MB, more than Policy tickets.attachMaxMb (${maxMb})`)
  // Links are left out: one could point the worker outside the copy.
  cpSync(attached, work, { recursive: true, filter: source => !lstatSync(source).isSymbolicLink() })
}

export function isRepository(folder: string): boolean {
  return existsSync(join(folder, '.git'))
}

function sizeOf(folder: string): number {
  let total = 0
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const path = join(folder, entry.name)
    total += entry.isDirectory() ? sizeOf(path) : lstatSync(path).size
  }
  return total
}

/**
 * The folder belongs to the owner, not to the worker principal, so git refuses it as "dubious
 * ownership". It is trusted for this clone only, through a global config file that names it and its
 * .git (the path a local clone checks): `-c` would not reach the upload-pack child, whose environment
 * git clears of command-line config, while global config is protected config that it keeps.
 */
function cloneOwned(attached: string, work: string): void {
  const trust = join(work, '..', 'clone.gitconfig')
  const path = attached.replaceAll('\\', '/')
  const quoted = (p: string): string => `"${p.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  writeFileSync(trust, `[safe]\n\tdirectory = ${quoted(path)}\n\tdirectory = ${quoted(`${path}/.git`)}\n`)
  try {
    execFileSync('git', ['-c', 'core.autocrlf=false', 'clone', '--quiet', '--no-hardlinks', '--no-tags', attached, '.'], {
      cwd: work, env: { ...process.env, GIT_CONFIG_GLOBAL: trust }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
  } finally {
    rmSync(trust, { force: true })
  }
}

/** The commit the folder started from; a folder made before the ref was recorded started at its first commit. */
function workBase(work: string): string {
  try {
    return git(work, 'rev-parse', '--verify', '--quiet', WORK_BASE_REF).trim()
  } catch {
    return git(work, 'rev-list', '--max-parents=0', 'HEAD').trim().split('\n')[0]!
  }
}

function identify(work: string): void {
  git(work, 'config', 'user.name', 'daemon worker')
  git(work, 'config', 'user.email', 'worker@daemon.invalid')
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 256 * 1_048_576 })
}

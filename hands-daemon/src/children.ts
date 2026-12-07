import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import type { HandsChild, HandsPaths, HandsRequest } from '@daemon/contract'

/**
 * Hands-world children: one `dsh --profile daemon-hands` ACP process per worker
 * session, with its own `DSH_HOME` (whose `profiles/` is rebuilt from the shared profile on each spawn), a
 * scrubbed environment, and a working folder inside its Ticket's folder (dsh itself runs from the
 * runtime folder; the client opens its ACP session in the checked `cwd`). A child lives only while its bridge
 * is attached: when the host side goes away, the child is killed, never left running unsupervised.
 */

/** How a child is started; tests swap in a stand-in ACP agent. */
export interface ChildCommand {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
}

export class HandsRefused extends Error {
  readonly code: 'bad-cwd' | 'too-many' | 'no-child' | 'attached' | 'bad-folder' | 'no-mode' | 'not-a-repository' | 'too-large' | 'no-log'

  constructor(code: HandsRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** Variables a child inherits from the daemon's own environment; nothing else crosses (no tokens). */
export const INHERITED_ENV = [
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'PATH', 'Path', 'SystemDrive', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'COMPUTERNAME', 'USERNAME', 'USERDOMAIN',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'TZ', 'HOME',
] as const

/**
 * The Corepack environment of every hands process (worker, check, probe): pnpm and yarn run from the
 * shared cache the install seeded, read-only to the worker (a fresh home per Ticket could never keep a
 * download, and the sandbox may not write the account's own cache), with no prompt and no pinning.
 * npm's own cache is left alone: on Linux the sandbox may write the account home but not the Ticket home.
 */
export function corepackEnv(paths: HandsPaths): Record<string, string> {
  return {
    ...existsSync(paths.corepackDir) ? { COREPACK_HOME: paths.corepackDir } : {},
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
  }
}

interface Child {
  readonly spawnId: string
  readonly ticketId: string
  readonly session: string
  readonly process: ChildProcess
  readonly startedAt: string
  attached: Duplex | null
}

/** `cwd`, resolved, if it is an existing folder inside the Ticket's own folder. */
export function ticketCwd(paths: HandsPaths, ticketId: string, requested: string): string {
  const ticketDir = join(paths.ticketsDir, ticketId)
  const cwd = resolve(requested)
  const inside = relative(ticketDir, cwd)
  if (inside.startsWith('..') || resolve(ticketDir, inside) !== cwd || !existsSync(cwd)) {
    throw new HandsRefused('bad-cwd', `cwd must be an existing folder inside the Ticket's folder ${ticketDir}`)
  }
  return cwd
}

export class Children {
  readonly paths: HandsPaths
  private readonly command: ChildCommand
  private readonly maxChildren: number
  private readonly live = new Map<string, Child>()

  constructor(paths: HandsPaths, command: ChildCommand, maxChildren = 4) {
    this.paths = paths
    this.command = command
    this.maxChildren = maxChildren
  }

  spawn(request: Extract<HandsRequest, { op: 'spawn' }>): { spawnId: string, pid: number | null } {
    const cwd = ticketCwd(this.paths, request.ticketId, request.cwd)
    if (this.live.size >= this.maxChildren) throw new HandsRefused('too-many', `already running ${this.live.size} children`)

    const home = this.prepareHome(request.ticketId)
    const env: Record<string, string> = {}
    for (const name of INHERITED_ENV) {
      const value = process.env[name]
      if (value !== undefined) env[name] = value
    }
    const tmp = join(home, 'tmp')
    // The worker account's own policy is Restricted, so PowerShell refused the `.ps1` shims npm and
    // Corepack install (`pnpm` resolves to pnpm.ps1); RemoteSigned lets local shims run, nothing downloaded.
    const powershell = process.platform === 'win32' ? { PSExecutionPolicyPreference: 'RemoteSigned' } : {}
    Object.assign(env, corepackEnv(this.paths), powershell, request.env, {
      DSH_HOME: home, TEMP: tmp, TMP: tmp, DAEMON_TICKET_ID: request.ticketId, DAEMON_WORKTREE: cwd,
      // Loopback (broker, baton RPC) never goes through the egress proxy.
      NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
    })

    const child = spawn(this.command.command, [...this.command.args], { cwd: this.command.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const spawnId = randomBytes(8).toString('hex')
    const entry: Child = { spawnId, ticketId: request.ticketId, session: request.session, process: child, startedAt: new Date().toISOString(), attached: null }
    this.live.set(spawnId, entry)
    // ACP is client-first, so nothing is lost before attach; stderr is diagnostics only.
    child.stdout!.pause()
    child.stderr!.resume()
    child.once('exit', () => {
      this.live.delete(spawnId)
      entry.attached?.end()
    })
    child.once('error', () => this.live.delete(spawnId))
    return { spawnId, pid: child.pid ?? null }
  }

  /** Throws unless `spawnId` is a live child with no bridge yet. */
  assertAttachable(spawnId: string): void {
    const entry = this.live.get(spawnId)
    if (!entry) throw new HandsRefused('no-child', `no child ${spawnId}`)
    if (entry.attached) throw new HandsRefused('attached', `child ${spawnId} already has a bridge`)
  }

  /** Bridges the child's stdio to `stream` until either side closes; closing the bridge kills the child. */
  attach(spawnId: string, stream: Duplex): void {
    this.assertAttachable(spawnId)
    const entry = this.live.get(spawnId)!
    entry.attached = stream
    stream.pipe(entry.process.stdin!)
    entry.process.stdout!.pipe(stream)
    stream.once('close', () => this.kill(spawnId))
  }

  kill(spawnId: string): boolean {
    const entry = this.live.get(spawnId)
    if (!entry) return false
    this.live.delete(spawnId)
    entry.process.kill()
    return true
  }

  list(): HandsChild[] {
    return [...this.live.values()].map(c => ({
      spawnId: c.spawnId, ticketId: c.ticketId, session: c.session, pid: c.process.pid ?? null, startedAt: c.startedAt, attached: c.attached !== null,
    }))
  }

  killAll(): void {
    for (const spawnId of [...this.live.keys()]) this.kill(spawnId)
  }

  /** `homes/<ticketId>` with `profiles/` junctioned to the shared hands profile. */
  private prepareHome(ticketId: string): string {
    const home = join(this.paths.homesDir, ticketId)
    mkdirSync(join(home, 'tmp'), { recursive: true })
    linkProfiles(this.paths.profilesDir, join(home, 'profiles'))
    return home
  }
}

/**
 * The shared profiles as this child's own: dsh rewrites a profile's root files on every
 * start, which the worker principal may not do to the shared copy, so each spawn gets fresh copies
 * of the files and links to the folders (node_modules, plugin state). A change a worker makes to its
 * copy is gone at its next spawn.
 */
export function linkProfiles(shared: string, own: string): void {
  rmSync(own, { recursive: true, force: true })
  mkdirSync(own, { recursive: true })
  for (const profile of readdirSync(shared, { withFileTypes: true })) {
    if (!profile.isDirectory()) continue
    const from = join(shared, profile.name)
    const to = join(own, profile.name)
    mkdirSync(to)
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.isDirectory() || lstatSync(join(from, entry.name)).isSymbolicLink()) symlinkSync(join(from, entry.name), join(to, entry.name), 'junction')
      else copyFileSync(join(from, entry.name), join(to, entry.name))
    }
  }
}

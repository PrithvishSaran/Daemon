import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Every on-disk location daemon uses, derived from one home directory. */
export interface DaemonPaths {
  /** `DSH_HOME` of the daemon host; never the owner's own `~/.dsh`. */
  readonly dshHome: string
  /** `<OS_HOME>`: daemon state. */
  readonly osHome: string
  readonly dbPath: string
  readonly osYaml: string
  /** The role of this install; never backed up. */
  readonly installYaml: string
  /** Owner accounts, written by the owner or the setup tool; the kernel reads it. */
  readonly ownerFile: string
  /** Raw inbound payloads, kept for audit. */
  readonly rawDir: string
  /** Files sent with chat messages, saved by the adapters; the only chat files work may receive. */
  readonly receivedDir: string
  readonly archiveDir: string
  readonly kernelDir: string
  /** Per-boot RPC secret; lives under the owner-only profile, unreadable to `dsh-hands`. */
  readonly rpcKeyFile: string
  readonly supervisorDir: string
  readonly stopFile: string
  readonly logDir: string
  readonly pipeName: string
  /** The kernel's `sites` pipe: the relay reaches a remote site's hands through it, with the RPC key. */
  readonly sitesPipeName: string
  /**
   * The hands world's root: `C:\ProgramData\dsh-hands` once the worker-principal install has run; until
   * then `<DSH_HOME>/hands` under the owner's account. `DAEMON_HANDS_ROOT` sets it.
   */
  readonly handsRoot: string
}

/** Where the hands daemon keeps its homes, batons and pipe secret, derived from its root. */
export interface HandsPaths {
  readonly root: string
  /** `DSH_HOME` of each hands-world child, one per Ticket. */
  readonly homesDir: string
  /** One folder per Ticket; the worker's worktree is `<ticket>/work`. */
  readonly ticketsDir: string
  /** Readable names for the work folders (`<date>-<title>-<id>` junctions to `tickets/<id>/work`) and result patches. */
  readonly sessionsDir: string
  /** The one shared hands profile; each child home junctions `profiles/` to `profilesDir`. */
  readonly profilesDir: string
  /**
   * Corepack's package-manager cache, seeded by the install from the owner's own cache and read-only to
   * workers: a worker home is fresh per Ticket and may not download, so `pnpm` works only from here.
   */
  readonly corepackDir: string
  /** Per-boot secret of the hands pipe; readable by the owner, never by a worker's tools (the daemon holds it). */
  readonly keyFile: string
  readonly logDir: string
  readonly pipeName: string
}

export function handsPaths(root: string): HandsPaths {
  const id = createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16)
  return {
    root,
    homesDir: join(root, 'homes'),
    ticketsDir: join(root, 'tickets'),
    sessionsDir: join(root, 'sessions'),
    profilesDir: join(root, 'profiles'),
    corepackDir: join(root, 'corepack'),
    keyFile: join(root, 'daemon', 'hands.key'),
    logDir: join(root, 'daemon', 'logs'),
    pipeName: process.platform === 'win32' ? String.raw`\\.\pipe\daemon-hands-` + id : join(root, 'daemon', 'hands.sock'),
  }
}

/**
 * The DeepSeek Harness checkout daemon runs on: `DAEMON_HARNESS`, else `deepseek-harness` beside this
 * repo (the workspace's `link:` dependencies already assume that layout).
 */
export function defaultHarnessDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.DAEMON_HARNESS ?? join(import.meta.dirname, '..', '..', '..', '..', 'deepseek-harness')
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): DaemonPaths {
  const dshHome = env.DAEMON_HOME ?? join(homedir(), '.daemon')
  const osHome = join(dshHome, 'os')
  const kernelDir = join(osHome, 'kernel')
  const supervisorDir = join(osHome, 'supervisor')
  return {
    dshHome,
    osHome,
    dbPath: join(osHome, 'os.db'),
    osYaml: join(osHome, 'os.yaml'),
    installYaml: join(osHome, 'install.yaml'),
    ownerFile: join(osHome, 'owner.yaml'),
    rawDir: join(osHome, 'raw'),
    receivedDir: join(osHome, 'received'),
    archiveDir: join(osHome, 'archive'),
    kernelDir,
    rpcKeyFile: join(kernelDir, 'rpc.key'),
    supervisorDir,
    stopFile: join(supervisorDir, 'STOP'),
    logDir: join(supervisorDir, 'logs'),
    pipeName: pipeNameFor(osHome, kernelDir),
    sitesPipeName: process.platform === 'win32' ? `${pipeNameFor(osHome, kernelDir)}-sites` : join(kernelDir, 'sites.sock'),
    handsRoot: env.DAEMON_HANDS_ROOT ?? join(dshHome, 'hands'),
  }
}

/** One pipe per home, so test homes never collide with the live kernel. */
function pipeNameFor(osHome: string, kernelDir: string): string {
  if (process.platform !== 'win32') return join(kernelDir, 'rpc.sock')
  const id = createHash('sha256').update(osHome.toLowerCase()).digest('hex').slice(0, 16)
  return String.raw`\\.\pipe\daemon-kernel-` + id
}

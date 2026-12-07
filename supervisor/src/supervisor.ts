import { existsSync, renameSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { type DaemonPaths, KERNEL_EXIT_NOT_BRAIN, listenPipe, loadInstall } from '@daemon/contract'
import { KernelClient } from '@daemon/core'
import type { SupervisorConfig } from './config.ts'
import { ManagedProcess } from './managed-process.ts'
import { RestartPolicy } from './restart-policy.ts'
import { RotatingLog } from './rotating-log.ts'

export type ProcessState = 'stopped' | 'running' | 'backoff' | 'held' | 'failed'

interface Slot {
  readonly proc: ManagedProcess
  readonly restarts: RestartPolicy
  /** How long a stop waits for a clean exit: the kernel stops on stdin close; dsh cannot, so it is killed. */
  readonly stopGraceMs: number
  state: ProcessState
  failedChecks: number
  timer?: NodeJS.Timeout
}

const KERNEL_READY_TIMEOUT_MS = 30_000
const KERNEL_STOP_GRACE_MS = 10_000
/** The hands daemon kills its children on SIGTERM; on Windows a stop is a kill either way. */
const HANDS_STOP_GRACE_MS = 0

/**
 * Keeps the kernel, the dsh host, (until the worker-principal install) the hands daemon and the panel running. The kernel
 * starts first and is never touched by a host restart. The STOP file holds the host down while the
 * kernel keeps running.
 */
export class Supervisor {
  private readonly paths: DaemonPaths
  private readonly config: SupervisorConfig
  private readonly log: RotatingLog
  private readonly kernel: Slot
  private readonly host: Slot | null
  private readonly hands: Slot | null
  private readonly panel: Slot | null
  private readonly siteLink: Slot | null
  /** `site`: this install lends its hands to a brain elsewhere and runs only the hands daemon and the site link. */
  private readonly role: 'brain' | 'site'
  /** Why the kernel is held down, when it refused to run (role `site`, or a sealed `os.db`). */
  private heldReason: string | null = null
  private lock: net.Server | null = null
  private healthTimer: NodeJS.Timeout | undefined
  private stopping = false

  constructor(paths: DaemonPaths, config: SupervisorConfig) {
    this.paths = paths
    this.config = config
    const logs = config.logs
    this.log = new RotatingLog(join(paths.logDir, 'supervisor.log'), logs)
    // Children always get the home this supervisor runs: the kernel reads DAEMON_HOME, the dsh host
    // reads DSH_HOME, and both must be this home, never ~/.dsh.
    const homeEnv = { DAEMON_HOME: paths.dshHome, DSH_HOME: paths.dshHome }
    const slot = (name: string, spec: SupervisorConfig['kernel'], stopGraceMs: number): Slot => ({
      proc: new ManagedProcess(name, { ...spec, env: { ...spec.env, ...homeEnv } }, new RotatingLog(join(paths.logDir, `${name}.log`), logs)),
      restarts: new RestartPolicy(config.backoff),
      stopGraceMs,
      state: 'stopped',
      failedChecks: 0,
    })
    this.kernel = slot('kernel', config.kernel, KERNEL_STOP_GRACE_MS)
    this.host = config.host ? slot('host', config.host, 0) : null
    this.hands = config.hands ? slot('hands', config.hands, HANDS_STOP_GRACE_MS) : null
    this.panel = config.panel ? slot('panel', config.panel, 0) : null
    this.siteLink = config.siteLink ? slot('site-link', config.siteLink, 0) : null
    this.role = loadInstall(paths.installYaml).role
  }

  async start(): Promise<void> {
    this.lock = await listenLock(`${this.paths.pipeName}-supervisor`)
    this.note(`supervisor starting (role ${this.role})`)
    if (this.role === 'site') {
      await this.sealOnce()
      this.kernel.state = 'held'
      this.heldReason = 'this install is a site: the brain runs elsewhere'
      if (this.hands) this.startChild(this.hands)
      if (this.siteLink) this.startChild(this.siteLink)
      else this.note('[ALERT] role site but supervisor.yaml has no siteLink; reinstall')
      this.healthTimer = setInterval(() => this.writeState(), this.config.healthIntervalMs)
      this.writeState()
      return
    }
    await this.startKernel()
    if (this.kernel.state === 'held') {
      this.writeState()
      return
    }
    if (this.hands) this.startChild(this.hands)
    if (this.panel) this.startChild(this.panel)
    this.reconcileHost()
    this.healthTimer = setInterval(() => void this.checkHealth(), this.config.healthIntervalMs)
    this.writeState()
  }

  async stop(): Promise<void> {
    this.stopping = true
    clearInterval(this.healthTimer)
    for (const slot of [this.siteLink, this.panel, this.host, this.hands, this.kernel]) {
      if (!slot) continue
      clearTimeout(slot.timer)
      await slot.proc.stop(slot.stopGraceMs)
      slot.state = 'stopped'
    }
    this.writeState()
    this.note('supervisor stopped')
    await new Promise<void>(resolve => this.lock ? this.lock.close(() => resolve()) : resolve())
  }

  status(): Record<'kernel' | 'host' | 'hands' | 'panel' | 'siteLink', { state: ProcessState, pid: number | null, recentRestarts: number, restartedAt: string[] } | null> & { role: 'brain' | 'site', heldReason: string | null } {
    const now = Date.now()
    const view = (s: Slot | null) => s && { state: s.state, pid: s.proc.pid, recentRestarts: s.restarts.recentRestarts, restartedAt: s.restarts.restartsSince(now) }
    return {
      role: this.role, heldReason: this.heldReason,
      kernel: view(this.kernel), host: view(this.host), hands: view(this.hands), panel: view(this.panel), siteLink: view(this.siteLink),
    }
  }

  /**
   * Before a site's link starts, an unsealed `os.db` left from when this install was a brain is sealed
   * by the kernel itself (`--seal`), so the kernel stays the only writer of that file.
   */
  private async sealOnce(): Promise<void> {
    const spec = this.config.kernel
    const child = spawn(spec.command, [...spec.args.filter(a => a !== '--supervised'), '--seal'], {
      cwd: spec.cwd, env: { ...process.env, ...spec.env, DAEMON_HOME: this.paths.dshHome, DSH_HOME: this.paths.dshHome }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
    child.stderr.on('data', (c: Buffer) => { out += c.toString('utf8') })
    const code = await new Promise<number | null>(resolve => child.once('close', resolve))
    this.note(`kernel --seal exited ${code}: ${out.trim().split('\n').at(-1) ?? ''}`)
  }

  private async startKernel(): Promise<void> {
    const slot = this.kernel
    slot.proc.start(code => this.onExit(slot, code))
    try {
      await slot.proc.waitForOutput('kernel ready', KERNEL_READY_TIMEOUT_MS)
      slot.state = 'running'
      slot.failedChecks = 0
      this.note(`kernel running pid=${slot.proc.pid}`)
    } catch (error) {
      if (slot.state === 'held') return
      this.note(`kernel failed to start: ${(error as Error).message}`)
      slot.proc.kill()
    }
  }

  private startHost(): void {
    this.startChild(this.host!)
  }

  private startChild(slot: Slot): void {
    slot.proc.start(code => this.onExit(slot, code))
    slot.state = 'running'
    this.note(`${slot.proc.name} running pid=${slot.proc.pid}`)
  }

  /** Starts or holds the host according to the STOP file. */
  private reconcileHost(): void {
    const slot = this.host
    if (!slot || this.stopping) return
    const stopRequested = existsSync(this.paths.stopFile)
    if (stopRequested && (slot.state === 'running' || slot.state === 'backoff')) {
      clearTimeout(slot.timer)
      slot.state = 'held'
      this.note('STOP file present: stopping the host')
      void slot.proc.stop(slot.stopGraceMs)
    } else if (stopRequested && slot.state === 'stopped') {
      slot.state = 'held'
      this.note('STOP file present: host held down')
    } else if (!stopRequested && (slot.state === 'held' || slot.state === 'stopped')) {
      this.startHost()
    }
  }

  private onExit(slot: Slot, code: number | null): void {
    if (slot === this.kernel && code === KERNEL_EXIT_NOT_BRAIN && !this.stopping) {
      // A refusal is not a crash: restarting cannot change the role or the seal.
      slot.state = 'held'
      this.heldReason = 'the kernel refused to run: this install is not the brain (see kernel.log)'
      this.note(`kernel refused to run (exit ${code}); held down`)
    }
    this.writeState()
    if (this.stopping || slot.state === 'held' || slot.state === 'failed') return
    this.note(`${slot.proc.name} exited with code ${code}`)
    const delay = slot.restarts.next(Date.now())
    if (delay === null) {
      slot.state = 'failed'
      this.note(`[ALERT] ${slot.proc.name} restarted ${this.config.backoff.maxRestarts} times within ${this.config.backoff.windowMs} ms; staying down`)
      return
    }
    slot.state = 'backoff'
    this.note(`restarting ${slot.proc.name} in ${delay} ms`)
    slot.timer = setTimeout(() => {
      if (slot.state !== 'backoff') return
      if (slot === this.kernel) void this.startKernel().then(() => this.writeState())
      else this.startChild(slot)
      this.writeState()
    }, delay)
  }

  private async checkHealth(): Promise<void> {
    if (this.stopping) return
    this.reconcileHost()
    if (this.kernel.state === 'running') {
      const healthy = await kernelHealthy(this.paths)
      this.kernel.failedChecks = healthy ? 0 : this.kernel.failedChecks + 1
      if (this.kernel.failedChecks >= this.config.maxFailedChecks) {
        this.note(`kernel failed ${this.kernel.failedChecks} health checks; restarting it`)
        this.kernel.failedChecks = 0
        this.kernel.proc.kill()
      }
    }
    this.writeState()
  }

  private note(line: string): void {
    const text = `${new Date().toISOString()} ${line}\n`
    this.log.write(text)
    process.stdout.write(text)
  }

  private writeState(): void {
    const file = join(this.paths.supervisorDir, 'state.json')
    writeFileSync(`${file}.tmp`, JSON.stringify({ updatedAt: new Date().toISOString(), supervisorPid: process.pid, ...this.status() }, null, 2))
    renameSync(`${file}.tmp`, file)
  }
}

async function kernelHealthy(paths: DaemonPaths): Promise<boolean> {
  try {
    const client = await KernelClient.connectTo(paths, 5000)
    try {
      return (await client.call('health', {})).ok
    } finally {
      client.close()
    }
  } catch {
    return false
  }
}

/** Binding a pipe is the single-instance lock: a second supervisor for the same home fails here. */
async function listenLock(pipeName: string): Promise<net.Server> {
  const server = net.createServer(socket => socket.destroy())
  try {
    await listenPipe(server, pipeName)
  } catch (error) {
    throw new Error(`another supervisor is running for this home (${(error as Error).message})`)
  }
  return server
}

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import type { ProcessSpec } from './config.ts'
import type { RotatingLog } from './rotating-log.ts'

/**
 * One child process: started from a spec, stdout/stderr captured into a rotating log. Its stdin is a
 * pipe only the supervisor holds; closing it asks a cooperating child (the kernel) to stop cleanly.
 *
 * On Windows, Node puts every child in a job object that kills it when the supervisor dies, so a
 * child never outlives the supervisor, even when Task Scheduler ends it hard.
 */
export class ManagedProcess {
  readonly name: string
  private readonly spec: ProcessSpec
  private readonly log: RotatingLog
  private child: ChildProcess | null = null

  constructor(name: string, spec: ProcessSpec, log: RotatingLog) {
    this.name = name
    this.spec = spec
    this.log = log
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null
  }

  /** Starts the child; `onExit` fires once when it exits for any reason. */
  start(onExit: (code: number | null) => void): void {
    const child = spawn(this.spec.command, this.spec.args, {
      cwd: this.spec.cwd,
      env: { ...process.env, ...this.spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stdin.on('error', () => {})
    const capture = (chunk: Buffer) => this.log.write(chunk.toString('utf8'))
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.once('error', error => this.log.write(`[supervisor] spawn failed: ${error.message}\n`))
    child.once('close', (code) => {
      if (this.child === child) this.child = null
      onExit(code)
    })
  }

  /** Waits for a line containing `marker` on the child's stdout. */
  async waitForOutput(marker: string, timeoutMs: number): Promise<void> {
    const child = this.child
    if (!child) throw new Error(`${this.name} is not running`)
    let seen = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name} did not print "${marker}" within ${timeoutMs} ms`)), timeoutMs)
      child.stdout!.on('data', (chunk: Buffer) => {
        seen = (seen + chunk.toString('utf8')).slice(-4096)
        if (seen.includes(marker)) {
          clearTimeout(timer)
          resolve()
        }
      })
      child.once('close', () => {
        clearTimeout(timer)
        reject(new Error(`${this.name} exited before printing "${marker}"`))
      })
    })
  }

  /** Closes stdin and waits up to `graceMs` for a clean exit, then kills the whole process tree. `0` kills at once. */
  async stop(graceMs: number): Promise<void> {
    const child = this.child
    if (!child || !this.running) return
    const exited = once(child, 'close')
    let timer: NodeJS.Timeout | undefined
    if (graceMs > 0) {
      child.stdin!.end()
      timer = setTimeout(() => killTree(child), graceMs)
    } else {
      killTree(child)
    }
    await exited
    clearTimeout(timer)
  }

  /** Kills at once, as a crash would. */
  kill(): void {
    if (this.child) killTree(this.child)
  }
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
  else child.kill('SIGKILL')
}

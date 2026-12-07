import { execFile } from 'node:child_process'
import { fit } from '../tickets/legs.ts'
import type { Measured } from './probes.ts'

/**
 * The `boot-audit` self-watch. The kernel (as the owner, or the
 * service user on Linux) runs the hands boot audit itself, read-only, at most every six hours, and
 * keeps the answer: the hands world cannot write the result it is judged by. Without the worker
 * principal installed there is nothing to audit; where no audit is designed it says so. On
 * Linux the hands world's own egress tripwire is folded in as a further failure, never as a pass.
 */

export interface AuditAnswer {
  readonly installed?: boolean
  readonly designed?: boolean
  readonly ok?: boolean
  readonly failures?: string[]
}

export interface AuditHooks {
  /** After each run of the audit: the kernel queues the tripwire there. */
  readonly afterRun?: (answer: AuditAnswer) => void
  /** Failures the tripwire's newest answer names. */
  readonly tripwire?: () => string[]
}

const EVERY_MS = 6 * 3_600_000

export class BootAuditCheck {
  private latest: Measured = { unknown: 'the boot audit has not run yet' }
  private answer: AuditAnswer | null = null
  private ranAt = Number.NEGATIVE_INFINITY
  private running = false
  private readonly run: () => Promise<string>
  private readonly now: () => Date
  private readonly hooks: AuditHooks

  constructor(run: () => Promise<string>, now: () => Date, hooks: AuditHooks = {}) {
    this.run = run
    this.now = now
    this.hooks = hooks
  }

  /** The newest answer; starts a fresh run in the background when the last is six hours old. */
  measure(): Measured {
    if (!this.running && this.now().getTime() - this.ranAt >= EVERY_MS) {
      this.running = true
      this.ranAt = this.now().getTime()
      // Nothing here may reject: an unhandled rejection ends the kernel.
      void this.run().then((out) => {
        try {
          this.answer = JSON.parse(out) as AuditAnswer
        } catch {
          this.latest = { unknown: 'the audit\'s answer could not be read' }
          return
        }
        this.latest = judgeAudit(this.answer)
        try {
          this.hooks.afterRun?.(this.answer)
        } catch {
          // The verdict stands; the watch reports a failing audit to the owner itself.
        }
      }, (error: unknown) => {
        this.latest = { unknown: `the audit could not run: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}` }
      }).finally(() => { this.running = false })
    }
    const tripped = this.answer?.installed === true ? this.hooks.tripwire?.() ?? [] : []
    if (tripped.length > 0 && 'value' in this.latest) return { value: { ok: false, detail: tripped.join('; ').slice(0, 300) } }
    return this.latest
  }

  /**
   * Whether this machine's hands world gets no work: a failing audit always; with
   * `requireAudit`, also no worker principal or no answer yet. Fails closed.
   */
  blocks(requireAudit: boolean): boolean {
    this.measure()
    const a = this.answer
    if (a === null) return requireAudit
    if (a.designed === false) return false
    if (a.installed === false) return requireAudit
    return a.ok !== true
  }
}

export function judgeAudit(answer: AuditAnswer): Measured {
  if (answer.designed === false) return { value: { ok: true, detail: 'no worker principal designed on this platform yet' } }
  if (answer.installed === false) return { value: { ok: true, detail: 'no worker principal installed: hands run as the owner' } }
  if (answer.ok === true) return { value: { ok: true, detail: 'pass' } }
  return { value: { ok: false, detail: (answer.failures ?? ['the audit failed']).slice(0, 3).join('; ').slice(0, 300) } }
}

/** The owner's alert for a failed audit, within the alert word cap (an over-cap alert is refused). */
export function auditAlert(failures: readonly string[], cap: number): string {
  return fit(`The hands boot audit failed, so work on this machine waits: ${failures.slice(0, 3).join('; ')}`, cap)
}

/** `node hands-daemon/src/audit-cli.ts --json` in its own process; exit 1 is a failing audit, not an error. */
export function runAuditCli(node: string, cli: string): () => Promise<string> {
  return () => new Promise((resolve, reject) => {
    execFile(node, [cli, '--json'], { timeout: 60_000, windowsHide: true }, (error, stdout) => {
      if (stdout.trim().startsWith('{')) resolve(stdout)
      else reject(error ?? new Error('no answer'))
    })
  })
}

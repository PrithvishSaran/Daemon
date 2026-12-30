import { randomUUID } from 'node:crypto'
import { CONCLUSION_BATCH_JSON_SCHEMA, ConclusionBatchSchema, DREAM_BATCH_JSON_SCHEMA, DreamBatchSchema, type MemoryPolicy } from '@daemon/contract'
import type { KernelClient } from '@daemon/core'
import { derivePrompt, dreamPrompt } from './prompts.ts'

/**
 * Memory Level 1's background runs in the host: the deriver and the nightly dream
 *. It decides when to run, hands the input to a subagent through a `MemoryRunner`, and gives
 * the result to the kernel, whose validator decides what is stored. Anything that keeps Level 1 from running is recorded as a Level 0 fallback;
 * capture never depends on it, so nothing is lost.
 */

/** What a memory subagent run came back with (dsh `SubagentResult`, narrowed). */
export interface MemoryRun {
  readonly stopReason: string
  readonly structured?: unknown
  readonly diagnostic?: string
}

export interface MemoryRunRequest {
  /**
   * The live Desk Agent to spawn under: the child takes its provider and model.
   * `null` when no Desk is live (nightly, or after the Desk ended): the runner uses a short-lived
   * host session with the owner's last Desk model instead.
   */
  readonly parent: unknown
  readonly preset: string
  readonly prompt: string
  readonly outputSchema: Record<string, unknown>
  readonly effort: MemoryPolicy['level1']['effort'][keyof MemoryPolicy['level1']['effort']]
  /** The child's session id: `memory-…`, so its usage is metered as the `memory` role. */
  readonly childId: string
}

export interface MemoryRunner {
  run(request: MemoryRunRequest, signal: AbortSignal): Promise<MemoryRun>
  /** The model a run will use (the Desk's), for budget admission. */
  model(): string
}

/**
 * Level 1's budget: asks the kernel to admit one run before it starts, on the first
 * request's size (prompt, plus about 2,000 tokens of persona and tool schema). Returns why not, or
 * `null` when admitted.
 */
export async function admitMemory(kernel: Pick<KernelClient, 'call'>, runner: MemoryRunner, prompt: string): Promise<string | null> {
  const admission = await kernel.call('budget.admit', {
    role: 'memory', model: runner.model(), estimate: { input: Math.ceil(prompt.length / 4) + 2000, cached: 0, output: 1500 },
  })
  return admission.ok ? null : `budget: ${admission.message}`
}

export type DeriveReason = 'idle' | 'new' | 'nightly'

export const MEMORY_PRESET = 'daemon-memory'
const BATCH_MAX = 50
/** Batches one run may take before it yields (a long backlog finishes at the next trigger). */
const BATCHES_PER_RUN = 4

interface Watched {
  readonly personId: string
  readonly parent: () => unknown
  readonly idle: () => boolean
  timer?: NodeJS.Timeout
}

export class Deriver {
  private readonly kernel: Pick<KernelClient, 'call'>
  private readonly runner: MemoryRunner
  private readonly policy: () => MemoryPolicy['level1']
  private readonly dreamedSince: (personId: string, at: Date) => boolean
  private readonly log: (message: string) => void
  private readonly watched = new Map<string, Watched>()
  private readonly abort = new AbortController()
  private running: Promise<unknown> | null = null
  private nightlyDay: string | null = null

  constructor(deps: {
    kernel: Pick<KernelClient, 'call'>, runner: MemoryRunner, policy: () => MemoryPolicy['level1']
    /** Whether a dream ran at or after `at`: a host restarted after the night must not run it again. */
    dreamedSince?: (personId: string, at: Date) => boolean
    log?: (message: string) => void
  }) {
    this.kernel = deps.kernel
    this.runner = deps.runner
    this.policy = deps.policy
    this.dreamedSince = deps.dreamedSince ?? (() => false)
    this.log = deps.log ?? (() => {})
  }

  /** A Desk session that may trigger the deriver once it goes idle. */
  watch(sessionId: string, personId: string, parent: () => unknown, idle: () => boolean): void {
    if (this.abort.signal.aborted) return
    if (!this.watched.has(sessionId)) this.watched.set(sessionId, { personId, parent, idle })
    this.activity(sessionId)
  }

  /** Any event on a watched session: the idle clock starts again. */
  activity(sessionId: string): void {
    const w = this.watched.get(sessionId)
    if (!w) return
    // The policy callback opens SQLite. Reuse the timer for this burst instead
    // of reopening the database for every streaming event.
    if (w.timer) {
      w.timer.refresh()
      return
    }
    w.timer = setTimeout(() => this.onIdle(sessionId), this.policy().idleSeconds * 1000)
    w.timer.unref()
  }

  /** `/new`: derive what is pending now, however little, under the ending Desk if it is live. */
  async newSession(personId: string): Promise<void> {
    const sessionId = [...this.watched].find(([, w]) => w.personId === personId)?.[0]
    await this.derive(personId, sessionId ? this.watched.get(sessionId)!.parent() ?? null : null, 'new')
  }

  /** The nightly sweep: everything pending, then the dream, under a host session. */
  async nightly(personId: string): Promise<void> {
    await this.exclusive(async () => {
      await this.runBatches(personId, null, 'nightly')
      await this.dream(personId)
    }, undefined)
  }

  /**
   * Called about once a minute. The nightly sweep runs once a day, at `nightlyAt` local time or, on a
   * machine that was off then, as soon as it is on. A run in flight holds it to the next tick.
   */
  tick(now: Date, personId: string): void {
    const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    const [h, m] = this.policy().nightlyAt.split(':').map(Number)
    const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m)
    if (this.nightlyDay === day || now < due || this.running) return
    this.nightlyDay = day
    if (this.dreamedSince(personId, due)) return
    void this.nightly(personId).catch(error => this.log(`memory nightly: ${String(error)}`))
  }

  /** Waits for a run in flight; later timers do nothing. */
  async stop(): Promise<void> {
    for (const w of this.watched.values()) clearTimeout(w.timer)
    this.watched.clear()
    this.abort.abort()
    await this.running?.catch(() => {})
  }

  /** One deriver run. Returns the batches applied. */
  async derive(personId: string, parent: unknown, reason: DeriveReason): Promise<number> {
    return this.exclusive(() => this.runBatches(personId, parent, reason), 0)
  }

  private onIdle(sessionId: string): void {
    const w = this.watched.get(sessionId)
    if (!w) return
    w.timer = undefined
    const parent = w.parent()
    // App sessions register on each capture. Disposed Desks no longer have
    // an agent and must not reschedule themselves forever.
    if (parent == null) this.watched.delete(sessionId)
    if (!w.idle()) {
      this.activity(sessionId)
      return
    }
    void this.derive(w.personId, parent ?? null, 'idle').catch(error => this.log(`memory deriver: ${String(error)}`))
  }

  /** Never two background runs at once: a trigger during a run does nothing. */
  private async exclusive<T>(work: () => Promise<T>, busy: T): Promise<T> {
    if (this.running || this.abort.signal.aborted) return busy
    const run = work()
    this.running = run
    try {
      return await run
    } finally {
      this.running = null
    }
  }

  private async runBatches(personId: string, parent: unknown, reason: DeriveReason): Promise<number> {
    let applied = 0
    for (let i = 0; i < BATCHES_PER_RUN; i++) {
      const policy = this.policy()
      if (!policy.enabled || this.abort.signal.aborted) return applied
      const batch = await this.kernel.call('memory.deriveBatch', { personId, max: BATCH_MAX })
      const enough = reason === 'idle' ? policy.minMessages : 1
      if (batch.paused || batch.messages.length < enough) return applied
      const result = await this.spawn(personId, 'derive', { parent, prompt: derivePrompt(batch), outputSchema: CONCLUSION_BATCH_JSON_SCHEMA, effort: policy.effort.derive })
      const parsed = ConclusionBatchSchema.safeParse(result)
      if (result === null || !parsed.success) {
        if (result !== null) await this.fallback(personId, 'derive', 'subagent returned no valid result')
        return applied
      }
      const outcome = await this.kernel.call('memory.applyDerived', { personId, upTo: batch.upTo, batch: parsed.data })
      this.log(`memory deriver (${reason}): ${outcome.accepted} stored, ${outcome.rejected} rejected${outcome.paused ? '; Level 1 paused' : ''}`)
      applied++
      if (outcome.paused || batch.pending <= batch.messages.length) return applied
    }
    return applied
  }

  /** The dream: only when a fact changed since the last one, and Level 1 is not paused. */
  private async dream(personId: string): Promise<void> {
    const policy = this.policy()
    if (!policy.enabled || this.abort.signal.aborted) return
    const { paused } = await this.kernel.call('memory.deriveBatch', { personId, max: 1 })
    const input = await this.kernel.call('memory.dreamInput', { personId })
    if (paused || !input.due) return
    const result = await this.spawn(personId, 'dream', { parent: null, prompt: dreamPrompt(input), outputSchema: DREAM_BATCH_JSON_SCHEMA, effort: policy.effort.dream })
    const parsed = DreamBatchSchema.safeParse(result)
    if (result === null || !parsed.success) {
      if (result !== null) await this.fallback(personId, 'dream', 'subagent returned no valid result')
      return
    }
    const outcome = await this.kernel.call('memory.applyDream', { personId, batch: parsed.data })
    this.log(`memory dream: ${outcome.superseded} retired, ${outcome.inductive} inductive, ${outcome.cardLines} card lines, ${outcome.rejected} rejected`)
  }

  /** One memory subagent; its structured result, or `null` after recording a Level 0 fallback. */
  private async spawn(personId: string, kind: 'derive' | 'dream', request: Omit<MemoryRunRequest, 'preset' | 'childId'>): Promise<unknown> {
    try {
      const refused = await admitMemory(this.kernel, this.runner, request.prompt)
      if (refused) {
        await this.fallback(personId, kind, refused)
        return null
      }
      const result = await this.runner.run({ ...request, preset: MEMORY_PRESET, childId: `memory-${randomUUID()}` }, this.abort.signal)
      if (result.stopReason === 'completed' && result.structured !== undefined) return result.structured
      await this.fallback(personId, kind, `subagent ended ${result.stopReason}${result.diagnostic ? `: ${result.diagnostic}` : ''}`)
    } catch (error) {
      await this.fallback(personId, kind, `subagent failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return null
  }

  private async fallback(personId: string, kind: 'derive' | 'dream', reason: string): Promise<void> {
    this.log(`memory ${kind} fell back to Level 0: ${reason}`)
    await this.kernel.call('memory.fallback', { personId, kind, reason: reason.slice(0, 2000) })
  }
}

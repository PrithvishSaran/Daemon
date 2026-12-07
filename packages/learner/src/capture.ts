import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { CANDIDATE_BATCH_JSON_SCHEMA, CandidateBatchSchema, type HandsPaths, type LearnerPolicy, type MethodResult, type Span } from '@daemon/contract'
import type { KernelClient } from '@daemon/core'
import { type LabelledText, project, readSessionLog } from './origin.ts'
import { reflectPrompt } from './prompts.ts'

export const REFLECT_PRESET = 'daemon-reflect'
/** Spans one episode may carry: the kernel's records first, then the newest session spans. */
const MAX_SPANS = 120

/** dsh subagents on the owner's Desk model, as memory Level 1 runs them. */
export interface ReflectRunner {
  run(request: { preset: string, prompt: string, outputSchema: Record<string, unknown>, effort: LearnerPolicy['effort'], childId: string, parent: null }, signal: AbortSignal):
  Promise<{ stopReason: string, structured?: unknown, diagnostic?: string }>
  model(): string
}

type Item = MethodResult<'learner.captureClaim'>['items'][number]

/**
 * Capture's host half: for each queued item, build the episode (the kernel's labelled
 * records plus each leg's or the Desk's session log, projected by origin), drop a multi-step
 * Ticket that a skill already covered or that took few steps, ask one reflection for at most three
 * lessons, and hand them to the kernel's G1 and staging.
 */
export class CaptureRunner {
  private readonly kernel: Pick<KernelClient, 'call'>
  private readonly runner: ReflectRunner
  private readonly hands: HandsPaths
  private readonly sessionsDir: string
  private readonly policy: () => LearnerPolicy
  private readonly abort = new AbortController()
  private busy = false

  constructor(deps: { kernel: Pick<KernelClient, 'call'>, runner: ReflectRunner, hands: HandsPaths, sessionsDir: string, policy: () => LearnerPolicy }) {
    this.kernel = deps.kernel
    this.runner = deps.runner
    this.hands = deps.hands
    this.sessionsDir = deps.sessionsDir
    this.policy = deps.policy
  }

  stop(): void {
    this.abort.abort()
  }

  /** One round; returns how many items it finished. One round at a time. */
  async tick(): Promise<number> {
    const policy = this.policy()
    if (this.busy || !(policy.enabled || policy.short.enabled)) return 0
    this.busy = true
    try {
      const { items } = await this.kernel.call('learner.captureClaim', { max: 2 })
      for (const item of items) {
        const { result, detail } = await this.capture(item).catch((error: unknown) => ({ result: 'failed' as const, detail: String(error) }))
        await this.kernel.call('learner.captureDone', { itemId: item.itemId, result, detail: detail.slice(0, 2000) })
      }
      return items.length
    } finally {
      this.busy = false
    }
  }

  private async capture(item: Item): Promise<{ result: 'captured' | 'skipped' | 'failed', detail: string }> {
    const session: LabelledText[] = []
    let toolCalls = 0
    const loaded = new Set<string>()
    const logs = item.kind === 'ticket'
      ? item.legs.map(leg => ({ path: findLog(join(this.hands.homesDir, item.ref, 'sessions'), leg.sessionId), label: `leg ${leg.number}`, sessionId: leg.sessionId }))
      : [{ path: findLog(this.sessionsDir, item.ref), label: 'desk', sessionId: item.ref }]
    for (const log of logs) {
      if (log.path === null) continue
      const p = project(readSessionLog(log.path), { context: item.kind === 'ticket' ? 'worker' : 'desk', label: log.label })
      session.push(...p.spans)
      toolCalls += p.toolCalls
      p.skillLoads.forEach(s => loaded.add(s))
      if (p.skillLoads.length > 0) {
        await this.kernel.call('learner.skillLoads', { sessionId: log.sessionId, ...item.kind === 'ticket' ? { ticketId: item.ref } : {}, skills: p.skillLoads })
      }
    }
    if (item.trigger === 'multi-step' && (toolCalls < this.policy().multiStepCalls || loaded.size > 0)) {
      return { result: 'skipped', detail: loaded.size > 0 ? `skills loaded: ${[...loaded].join(', ')}` : `${toolCalls} tool calls` }
    }
    // The owner's own words about a correction (`/wrong …`) are the lesson's real source.
    const own: LabelledText[] = item.note ? [{ origin: 'owner', label: 'owner: /wrong', text: item.note }] : []
    const fixed = [...item.spans, ...own]
    const kept = [...fixed, ...session.slice(-(MAX_SPANS - fixed.length))].slice(0, MAX_SPANS)
    if (kept.length === 0) return { result: 'skipped', detail: 'nothing to read' }
    const spans: Span[] = kept.map((s, i) => ({ id: `s${i + 1}`, origin: s.origin, label: s.label.slice(0, 120), text: s.text.slice(0, 8000) }))
    const { episodeId, created } = await this.kernel.call('learner.episode', {
      kind: item.kind, ref: item.ref, trigger: item.trigger, outcome: item.kind === 'desk' ? 'corrected' : 'success', spans,
    })
    if (!created) return { result: 'skipped', detail: 'episode already captured' }

    const prompt = reflectPrompt({ kind: item.kind, trigger: item.trigger, note: item.note, spans })
    const admission = await this.kernel.call('budget.admit', {
      role: 'learner', model: this.runner.model(), estimate: { input: Math.ceil(prompt.length / 4) + 2000, cached: 0, output: 1500 },
    })
    if (!admission.ok) return { result: 'failed', detail: `budget: ${admission.message}` }
    const run = await this.runner.run({
      preset: REFLECT_PRESET, prompt, outputSchema: CANDIDATE_BATCH_JSON_SCHEMA as unknown as Record<string, unknown>,
      effort: this.policy().effort, childId: `learn-${randomUUID()}`, parent: null,
    }, this.abort.signal)
    const batch = CandidateBatchSchema.safeParse(run.structured)
    if (!batch.success) return { result: 'failed', detail: `reflection gave no valid lessons (${run.stopReason}${run.diagnostic ? `: ${run.diagnostic}` : ''})` }
    if (batch.data.candidates.length === 0) return { result: 'captured', detail: 'no lessons proposed' }
    const { results } = await this.kernel.call('learner.stage', { episodeId, candidates: batch.data.candidates })
    const staged = results.filter(r => r.status === 'staged').length
    return { result: 'captured', detail: `${staged} staged, ${results.length - staged} refused${results.filter(r => r.reason).map(r => `; ${r.reason}`).join('')}` }
  }
}

/** `<root>/<workspace>/<sessionId>/session.v4.jsonl.zstd`, or null. */
export function findLog(root: string, sessionId: string): string | null {
  if (!existsSync(root)) return null
  for (const workspace of readdirSync(root)) {
    const path = join(root, workspace, sessionId, 'session.v4.jsonl.zstd')
    if (existsSync(path)) return path
  }
  return null
}

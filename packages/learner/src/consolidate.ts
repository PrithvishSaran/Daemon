import type { LearnerPolicy, MethodResult } from '@daemon/contract'
import { type ArmResult, type ReplayDeps, type SkillUnderTest, freeze, runArm } from './replay.ts'

type Work = NonNullable<MethodResult<'learner.consolidateClaim'>['work']>

/**
 * Consolidate's host half: freeze new replay sources, then for each candidate on the
 * night's list run every in-scope replay `seeds` times per arm (with the library as it would be with
 * the candidate, and as it is), record each run, and ask the kernel to judge. Before every arm the
 * learning budget must admit it; once it does not, the night stops and the digest says why.
 */
export class ConsolidateRunner {
  private readonly deps: ReplayDeps
  private readonly learnDir: string
  private readonly policy: () => LearnerPolicy
  private readonly arm: typeof runArm
  /** The model replay children run on (the worker route), for admission. */
  private readonly model: () => string
  private busy = false

  constructor(deps: { replay: ReplayDeps, learnDir: string, policy: () => LearnerPolicy, model: () => string, arm?: typeof runArm }) {
    this.deps = deps.replay
    this.learnDir = deps.learnDir
    this.policy = deps.policy
    this.model = deps.model
    this.arm = deps.arm ?? runArm
  }

  /** One night if one is due; returns the digest line, or null. */
  async tick(): Promise<string | null> {
    if (this.busy || !this.policy().enabled) return null
    this.busy = true
    try {
      const { kernel } = this.deps
      const { sources } = await kernel.call('learner.replaySources', { max: 5 })
      for (const source of sources) await freeze(this.deps, this.learnDir, source, this.policy())
      const { work } = await kernel.call('learner.consolidateClaim', {})
      if (work === null) return null
      const { runs, stoppedBy } = await this.night(work)
      return (await kernel.call('learner.consolidateDone', { runId: work.runId, replays: runs, stoppedBy })).line
    } finally {
      this.busy = false
    }
  }

  private async night(work: Work): Promise<{ runs: number, stoppedBy: string | null }> {
    const { kernel } = this.deps
    let runs = 0
    for (const candidate of work.candidates) {
      for (const replay of candidate.replays) {
        for (const arm of ['without', 'with'] as const) {
          const skill: SkillUnderTest | null = arm === 'with' ? candidate.withSkill : candidate.withoutSkill
          for (let seed = replay.runs[arm]; seed < work.seeds; seed++) {
            const model = this.model()
            const admission = await kernel.call('budget.admit', { role: 'learner', model, estimate: { input: 8000, cached: 0, output: 1500 } })
            if (!admission.ok) return { runs, stoppedBy: admission.message }
            const { runId } = await kernel.call('learner.runStart', { replayId: replay.replayId, candidateId: candidate.candidateId, arm, seed })
            let result: ArmResult | null = null
            let error: string | null = null
            try {
              result = await this.arm(this.deps, replay, skill, { model, effort: work.effort, minutes: work.minutes })
            } catch (caught) {
              error = String(caught).slice(0, 2000)
            }
            await kernel.call('learner.runEnd', { runId, passed: result?.passed ?? null, report: result, error })
            runs++
          }
        }
      }
      await kernel.call('learner.judge', { runId: work.runId, candidateId: candidate.candidateId })
    }
    // Retention: each due older replay once, on the library as it is.
    for (const replay of work.retention) {
      const model = this.model()
      const admission = await kernel.call('budget.admit', { role: 'learner', model, estimate: { input: 8000, cached: 0, output: 1500 } })
      if (!admission.ok) return { runs, stoppedBy: admission.message }
      const { runId } = await kernel.call('learner.runStart', { replayId: replay.replayId, candidateId: null, arm: 'without', seed: 0 })
      const result = await this.arm(this.deps, replay, null, { model, effort: work.effort, minutes: work.minutes }).catch((caught: unknown) => String(caught))
      await kernel.call('learner.runEnd', typeof result === 'string' ? { runId, passed: null, report: null, error: result.slice(0, 2000) } : { runId, passed: result.passed, report: result, error: null })
      runs++
    }
    return { runs, stoppedBy: null }
  }
}

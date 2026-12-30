import { randomUUID } from 'node:crypto'
import { type EvolvePolicy, type EvolveWork, type LearnerPolicy, MUTATION_JSON_SCHEMA, MutationSchema } from '@daemon/contract'
import { REFLECT_PRESET, type ReflectRunner } from './capture.ts'
import { mutatePrompt } from './prompts.ts'
import { type ReplayDeps, runArm } from './replay.ts'

type Replay = EvolveWork['validation'][number]
const ARM_ESTIMATE = { input: 8000, cached: 0, output: 1500 }

/**
 * Evolve's host half: one round when the kernel opens one. Observations of live
 * rollouts first (fresh validation runs of the variant), then the parent's scores if it has none,
 * then one reflective mutation, the child through G6 (the kernel), and the child's scores on
 * validation and the hidden holdout. Every model call and arm is admitted by the learning budget
 * first; once one is not, the round ends and says why.
 */
export class EvolveRunner {
  private readonly deps: ReplayDeps
  private readonly runner: ReflectRunner
  private readonly learner: () => LearnerPolicy
  private readonly evolve: () => EvolvePolicy
  private readonly model: () => string
  private readonly arm: typeof runArm
  private readonly abort = new AbortController()
  private busy = false

  constructor(deps: { replay: ReplayDeps, runner: ReflectRunner, learner: () => LearnerPolicy, evolve: () => EvolvePolicy, model: () => string, arm?: typeof runArm }) {
    this.deps = deps.replay
    this.runner = deps.runner
    this.learner = deps.learner
    this.evolve = deps.evolve
    this.model = deps.model
    this.arm = deps.arm ?? runArm
  }

  stop(): void {
    this.abort.abort()
  }

  /** One round if one is open; returns its digest line, or null. */
  async tick(): Promise<string | null> {
    if (this.busy || !this.evolve().enabled || !this.learner().enabled) return null
    this.busy = true
    try {
      const { kernel } = this.deps
      const { work } = await kernel.call('evolve.claim', {})
      if (work === null) return null
      let stoppedBy: string | null = null
      try {
        await this.round(work)
      } catch (error) {
        stoppedBy = error instanceof OutOfBudget ? error.message : `failed: ${String(error).slice(0, 250)}`
      }
      return (await kernel.call('evolve.done', { roundId: work.roundId, stoppedBy })).line
    } finally {
      this.busy = false
    }
  }

  private async round(work: EvolveWork): Promise<void> {
    const { kernel } = this.deps
    for (const job of work.observe) {
      let passed = 0
      for (const replay of job.replays) passed += (await this.score(work, job.variantId, job.body, replay, 0, false)) ? 1 : 0
      if (job.replays.length > 0) await kernel.call('evolve.observe', { rolloutId: job.rolloutId, passed, total: job.replays.length })
    }
    if (!work.parent.evaluated) {
      await this.evaluate(work, work.parent.variantId, work.parent.body)
      await kernel.call('evolve.judge', { roundId: work.roundId, variantId: work.parent.variantId })
    }
    const prompt = mutatePrompt({ skill: work.skill.name, description: work.skill.description, body: work.parent.body, failures: work.failures })
    await this.admit(Math.ceil(prompt.length / 4) + 2000)
    const run = await this.runner.run({
      preset: REFLECT_PRESET, prompt, outputSchema: MUTATION_JSON_SCHEMA as unknown as Record<string, unknown>,
      effort: work.effort, childId: `evolve-${randomUUID()}`, parent: null,
    }, this.abort.signal)
    const mutation = MutationSchema.safeParse(run.structured)
    if (!mutation.success) throw new Error(`the mutation gave no valid revision (${run.stopReason}${run.diagnostic ? `: ${run.diagnostic}` : ''})`)
    const { harness } = mutation.data
    if (harness.title.trim() !== '' && harness.problem.trim() !== '' && harness.proposal.trim() !== '') {
      await kernel.call('evolve.harness', { roundId: work.roundId, title: harness.title.trim(), problem: harness.problem.trim(), proposal: harness.proposal.trim() })
    }
    if (mutation.data.body.trim() === '') return
    const { variantId } = await kernel.call('evolve.propose', { roundId: work.roundId, parentId: work.parent.variantId, body: mutation.data.body, rationale: mutation.data.rationale })
    if (variantId === null) return
    await this.evaluate(work, variantId, mutation.data.body)
    await kernel.call('evolve.judge', { roundId: work.roundId, variantId })
  }

  /** Every validation and holdout replay `seeds` times, with the variant as the skill. */
  private async evaluate(work: EvolveWork, variantId: string, body: string): Promise<void> {
    for (const replay of [...work.validation, ...work.holdout]) {
      for (let seed = 0; seed < work.seeds; seed++) await this.score(work, variantId, body, replay, seed, true)
    }
  }

  private async score(work: EvolveWork, variantId: string, body: string, replay: Replay, seed: number, record: boolean): Promise<boolean> {
    const model = this.model()
    await this.admit(ARM_ESTIMATE.input, model)
    let passed: boolean | null = null
    let report: unknown = null
    let error: string | null = null
    try {
      const result = await this.arm(this.deps, replay, { name: work.skill.name, description: work.skill.description, body }, { model, effort: work.effort, minutes: work.minutes })
      passed = result.passed
      report = result
    } catch (caught) {
      error = String(caught).slice(0, 2000)
    }
    if (record) await this.deps.kernel.call('evolve.run', { roundId: work.roundId, variantId, replayId: replay.replayId, seed, passed, report, error })
    // A failed run supplies no evidence. Do not mark it as a failed task or score a partial set.
    if (passed === null) throw new Error(error ?? 'Replay failed')
    return passed
  }

  private async admit(input: number, model = this.runner.model()): Promise<void> {
    const admission = await this.deps.kernel.call('budget.admit', { role: 'learner', model, estimate: { ...ARM_ESTIMATE, input } })
    if (!admission.ok) throw new OutOfBudget(admission.message)
  }
}

class OutOfBudget extends Error {}

import { EvolvePolicySchema, LearnerPolicySchema } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import type { ReflectRunner } from '../src/capture.ts'
import { EvolveRunner } from '../src/evolve.ts'
import type { ReplayDeps } from '../src/replay.ts'

const replay = (id: string) => ({ site: 'demo', taskClass: 'campaign', replayId: id, request: `request ${id}`, repoPath: 'C:/r', baseCommit: 'abc1234', checks: [] })
const work = (overrides: Record<string, unknown> = {}) => ({
  roundId: 'round1', skill: { name: 'run-tests', description: 'd' }, parent: { variantId: 'p1', body: 'Run the tests.\nNever push.', evaluated: false },
  failures: [{ request: 'request v1', checks: [{ id: 'c1', output: 'lint failed' }] }], validation: [replay('v1')], holdout: [replay('h1')],
  seeds: 2, effort: 'medium', minutes: 5, observe: [], ...overrides,
})

function fakeKernel(w: unknown, admitUntil = Infinity, propose: { variantId: string | null, refused: string | null } = { variantId: 'c1', refused: null }) {
  const calls: Array<[string, Record<string, unknown>]> = []
  let admitted = 0
  const kernel = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params])
      switch (method) {
        case 'evolve.claim': return { work: w }
        case 'budget.admit': return admitted++ < admitUntil ? { ok: true, remainingPct: null } : { ok: false, reason: 'learning-pct', message: 'learning budget used up' }
        case 'evolve.run': return { ok: true }
        case 'evolve.judge': return { verdict: 'kept', reason: 'r' }
        case 'evolve.propose': return propose
        case 'evolve.harness': return { proposalId: 'h', branch: null, refused: null }
        case 'evolve.observe': return { event: 'hold', reason: 'r' }
        case 'evolve.done': return { line: `done ${JSON.stringify(params)}` }
        default: throw new Error(`unexpected ${method}`)
      }
    },
  }
  return { kernel, calls }
}

const mutation = (structured: unknown): ReflectRunner & { prompts: string[] } => {
  const prompts: string[] = []
  return { prompts, model: () => 'm', run: async (request) => { prompts.push(request.prompt); return { stopReason: 'end', structured } } }
}

const on = () => ({ learner: () => ({ ...LearnerPolicySchema.parse({}), enabled: true }), evolve: () => ({ ...EvolvePolicySchema.parse({}), enabled: true }) })
const noHarness = { title: '', problem: '', proposal: '' }

describe('the Evolve runner', () => {
  it('scores an unscored parent, mutates from validation failures only, proposes the child, scores it on validation and holdout, and asks the kernel to judge each', async () => {
    const { kernel, calls } = fakeKernel(work())
    const runner = mutation({ body: 'Run the tests and the linter.\nNever push.', rationale: 'lint', harness: noHarness })
    const arms: Array<[string, string]> = []
    const evolve = new EvolveRunner({
      replay: { kernel } as unknown as ReplayDeps, runner, ...on(), model: () => 'm',
      arm: async (_d, r, s) => { arms.push([r.replayId, s!.body.split('\n')[0]!]); return { passed: true, checks: [], ms: 1 } },
    })
    expect(await evolve.tick()).toBe('done {"roundId":"round1","stoppedBy":null}')
    expect(arms).toEqual([
      ['v1', 'Run the tests.'], ['v1', 'Run the tests.'], ['h1', 'Run the tests.'], ['h1', 'Run the tests.'],
      ['v1', 'Run the tests and the linter.'], ['v1', 'Run the tests and the linter.'], ['h1', 'Run the tests and the linter.'], ['h1', 'Run the tests and the linter.'],
    ])
    expect(calls.filter(([m]) => m === 'evolve.judge').map(([, p]) => p.variantId)).toEqual(['p1', 'c1'])
    expect(runner.prompts[0]).toContain('lint failed')
    expect(runner.prompts[0]).not.toContain('request h1')
    expect(calls.some(([m]) => m === 'evolve.harness')).toBe(false)
  })

  it('a harness diagnosis goes to the kernel as a proposal; a G6 refusal ends the round without scoring', async () => {
    const { kernel, calls } = fakeKernel(work({ parent: { variantId: 'p1', body: 'b', evaluated: true } }), Infinity, { variantId: null, refused: 'G6: x' })
    const harness = { title: 'Let workers run node --test', problem: 'spawn EPERM in the sandbox', proposal: 'Route test runs through baton_run.' }
    const runner = mutation({ body: 'new', rationale: 'r', harness })
    let arms = 0
    await new EvolveRunner({ replay: { kernel } as unknown as ReplayDeps, runner, ...on(), model: () => 'm', arm: async () => { arms++; return { passed: true, checks: [], ms: 1 } } }).tick()
    expect(calls.find(([m]) => m === 'evolve.harness')![1]).toEqual({ roundId: 'round1', ...harness })
    expect(arms).toBe(0)
    expect(calls.some(([m]) => m === 'evolve.judge')).toBe(false)
  })

  it('does not score a partial replay set or penalize a rollout when the worker drops', async () => {
    const job = { rolloutId: 'ro1', variantId: 'v9', body: 'b', replays: [replay('v1')] }
    for (const observe of [[], [job]]) {
      const { kernel, calls } = fakeKernel(work({ observe }))
      const line = await new EvolveRunner({
        replay: { kernel } as unknown as ReplayDeps, runner: mutation({}), ...on(), model: () => 'm',
        arm: async () => { throw new Error('worker dropped') },
      }).tick()
      expect(line).toContain('worker dropped')
      expect(calls.some(([method]) => method === 'evolve.observe' || method === 'evolve.judge')).toBe(false)
      if (!observe.length) expect(calls.find(([method]) => method === 'evolve.run')?.[1]).toMatchObject({ passed: null })
    }
  })

  it('observes live rollouts first, stops the round when the budget refuses and says why, and does nothing while Evolve is off', async () => {
    const observe = [{ rolloutId: 'ro1', variantId: 'v9', body: 'b', replays: [replay('v1'), replay('v2')] }]
    const { kernel, calls } = fakeKernel(work({ observe }), 2)
    let n = 0
    const line = await new EvolveRunner({ replay: { kernel } as unknown as ReplayDeps, runner: mutation({}), ...on(), model: () => 'm', arm: async () => ({ passed: n++ === 0, checks: [], ms: 1 }) }).tick()
    expect(calls.find(([m]) => m === 'evolve.observe')![1]).toEqual({ rolloutId: 'ro1', passed: 1, total: 2 })
    expect(line).toBe('done {"roundId":"round1","stoppedBy":"learning budget used up"}')

    const off = fakeKernel(work())
    expect(await new EvolveRunner({ replay: { kernel: off.kernel } as unknown as ReplayDeps, runner: mutation({}), ...on(), evolve: () => EvolvePolicySchema.parse({}), model: () => 'm' }).tick()).toBeNull()
    expect(off.calls).toEqual([])
  })
})

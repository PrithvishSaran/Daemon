import { LearnerPolicySchema } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { ConsolidateRunner } from '../src/consolidate.ts'
import type { ReplayDeps } from '../src/replay.ts'

const skill = { name: 'the-answer', description: 'd', body: 'ANSWER=42' }
const replay = (id: string, runs = { with: 0, without: 0 }) => ({ site: 'demo', taskClass: 'campaign', replayId: id, request: 'do it', repoPath: 'C:/r', baseCommit: 'abc1234', checks: [], runs })

/** The kernel calls the runner makes, recorded; `admitUntil` admits that many arms, then refuses. */
function fakeKernel(work: unknown, admitUntil = Infinity) {
  const calls: Array<[string, unknown]> = []
  let admitted = 0
  const kernel = {
    call: async (method: string, params: unknown) => {
      calls.push([method, params])
      switch (method) {
        case 'learner.replaySources': return { sources: [] }
        case 'learner.consolidateClaim': return { work }
        case 'budget.admit': return admitted++ < admitUntil ? { ok: true, remainingPct: null } : { ok: false, reason: 'learning-pct', message: 'learning spend today would pass its daily budget of 0.5' }
        case 'learner.runStart': return { runId: `run-${calls.length}` }
        case 'learner.runEnd': return { ok: true }
        case 'learner.judge': return { verdict: 'admit', reason: 'ok' }
        case 'learner.consolidateDone': return { line: `done ${JSON.stringify(params)}` }
        default: throw new Error(`unexpected ${method}`)
      }
    },
  }
  return { kernel, calls }
}

const policy = () => ({ ...LearnerPolicySchema.parse({}), enabled: true, seeds: 2 })

describe('the Consolidate runner', () => {
  it('runs each replay seeds times per arm, the with arm carrying the candidate, resumes recorded runs, then asks the kernel to judge', async () => {
    const work = { runId: 'n1', seeds: 2, effort: 'medium', minutes: 5, candidates: [{ candidateId: 'c1', skill: 'the-answer', withSkill: skill, withoutSkill: null, replays: [replay('r1'), replay('r2', { with: 2, without: 1 })] }], retention: [replay('old')] }
    const { kernel, calls } = fakeKernel(work)
    const arms: Array<[string, string | null]> = []
    const runner = new ConsolidateRunner({
      replay: { kernel } as unknown as ReplayDeps, learnDir: 'C:/learn', policy, model: () => 'gpt-6.1-terra',
      arm: async (_d, r, s) => { arms.push([r.replayId, s?.name ?? null]); return { passed: s !== null, checks: [], ms: 1 } },
    })
    expect(await runner.tick()).toBe('done {"runId":"n1","replays":6,"stoppedBy":null}')
    expect(arms).toEqual([['r1', null], ['r1', null], ['r1', 'the-answer'], ['r1', 'the-answer'], ['r2', null], ['old', null]])
    expect(calls.filter(([m]) => m === 'learner.runEnd').map(([, p]) => (p as { passed: boolean }).passed)).toEqual([false, false, true, true, false, false])
    // The retention run has no candidate.
    expect(calls.filter(([m]) => m === 'learner.runStart').at(-1)).toEqual(['learner.runStart', { replayId: 'old', candidateId: null, arm: 'without', seed: 0 }])
    expect(calls.filter(([m]) => m === 'learner.judge')).toEqual([['learner.judge', { runId: 'n1', candidateId: 'c1' }]])
  })

  it('stops the night when the learning budget refuses an arm, and says why', async () => {
    const work = { runId: 'n1', seeds: 2, effort: 'medium', minutes: 5, candidates: [{ candidateId: 'c1', skill: 'x', withSkill: skill, withoutSkill: null, replays: [replay('r1')] }], retention: [] }
    const { kernel, calls } = fakeKernel(work, 1)
    const runner = new ConsolidateRunner({ replay: { kernel } as unknown as ReplayDeps, learnDir: 'C:/learn', policy, model: () => 'm', arm: async () => ({ passed: true, checks: [], ms: 1 }) })
    expect(await runner.tick()).toBe('done {"runId":"n1","replays":1,"stoppedBy":"learning spend today would pass its daily budget of 0.5"}')
    expect(calls.some(([m]) => m === 'learner.judge')).toBe(false)
  })

  it('does nothing while learning is off or no night is due', async () => {
    const off = fakeKernel(null)
    expect(await new ConsolidateRunner({ replay: { kernel: off.kernel } as unknown as ReplayDeps, learnDir: 'x', policy: () => ({ ...policy(), enabled: false }), model: () => 'm' }).tick()).toBeNull()
    expect(off.calls).toEqual([])
    const idle = fakeKernel(null)
    expect(await new ConsolidateRunner({ replay: { kernel: idle.kernel } as unknown as ReplayDeps, learnDir: 'x', policy, model: () => 'm' }).tick()).toBeNull()
    expect(idle.calls.map(([m]) => m)).toEqual(['learner.replaySources', 'learner.consolidateClaim'])
  })
})

import type { BatonContract, CheckerVerdict, CodeRun, ContractCriterion } from '@daemon/contract'

/**
 * How a check is decided, by code: executable criteria are judged by their code run
 * against the contract's threshold before the checker's word counts, and the checker cannot pass
 * one whose run failed. A rubric pass counts only with a reproduction that code re-ran and saw.
 * A sign-off also needs every requester criterion covered by some contract criterion.
 */

export interface CriterionJudgement {
  readonly criterion: string
  readonly result: 'pass' | 'fail'
  readonly reason: string
}

export interface Judgement {
  readonly result: 'pass' | 'fail'
  readonly criteria: readonly CriterionJudgement[]
  /** Requester criteria (0-based) no contract criterion covers (sign-off only). */
  readonly uncovered: readonly number[]
}

export function codePasses(criterion: ContractCriterion, run: CodeRun | undefined): boolean {
  if (criterion.check.kind !== 'command' || !run || run.timedOut) return false
  return run.exitCode === criterion.check.expectExit && (criterion.check.expectOutput === undefined || run.output.includes(criterion.check.expectOutput))
}

export function reproduces(run: CodeRun | undefined, observed: string): boolean {
  return run !== undefined && !run.timedOut && run.exitCode === 0 && run.output.includes(observed.trim())
}

const short = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300)

export function judge(input: {
  kind: 'signoff' | 'verdict', contract: BatonContract, requesterCriteria: number, verdict: CheckerVerdict | null, code: readonly CodeRun[], reproductions: readonly CodeRun[]
}): Judgement {
  const item = (id: string) => input.verdict?.items.find(i => i.criterion === id)
  const criteria = input.contract.criteria.map((c): CriterionJudgement => {
    const said = item(c.id)
    if (input.kind === 'signoff') {
      if (!said) return { criterion: c.id, result: 'fail', reason: 'the checker gave no verdict' }
      return { criterion: c.id, result: said.result, reason: short(said.evidence) }
    }
    if (c.check.kind === 'command') {
      const run = input.code.find(r => r.criterion === c.id)
      if (!codePasses(c, run)) {
        const ran = !run ? 'did not run' : run.timedOut ? 'timed out' : `exit ${run.exitCode}${c.check.expectOutput === undefined ? '' : `, output ${run.output.includes(c.check.expectOutput) ? 'has' : 'lacks'} "${c.check.expectOutput}"`}`
        return { criterion: c.id, result: 'fail', reason: `\`${c.check.command}\`: ${ran}${said?.result === 'pass' ? ' (the checker said pass; code decides)' : ''}` }
      }
      if (said?.result === 'fail') return { criterion: c.id, result: 'fail', reason: short(said.evidence) }
      return { criterion: c.id, result: 'pass', reason: `\`${c.check.command}\` met its threshold` }
    }
    if (!said) return { criterion: c.id, result: 'fail', reason: 'the checker gave no verdict' }
    if (said.result === 'fail') return { criterion: c.id, result: 'fail', reason: short(said.evidence) }
    if (!said.reproduction) return { criterion: c.id, result: 'fail', reason: 'a pass without a reproduction' }
    if (!reproduces(input.reproductions.find(r => r.criterion === c.id), said.reproduction.observed)) {
      return { criterion: c.id, result: 'fail', reason: `the reproduction \`${short(said.reproduction.command)}\` did not reproduce` }
    }
    return { criterion: c.id, result: 'pass', reason: short(said.evidence) }
  })
  const covered = new Set(input.contract.criteria.flatMap(c => c.covers))
  const uncovered = input.kind === 'signoff' ? Array.from({ length: input.requesterCriteria }, (_, i) => i).filter(i => !covered.has(i)) : []
  const result = uncovered.length === 0 && criteria.every(c => c.result === 'pass') ? 'pass' : 'fail'
  return { result, criteria, uncovered }
}

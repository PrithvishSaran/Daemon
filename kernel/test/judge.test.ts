import { BatonContractSchema, type CodeRun } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { judge } from '../src/tickets/judge.ts'

const contract = BatonContractSchema.parse({
  criteria: [
    { id: 'tests', text: 'Tests pass', check: { kind: 'command', command: 'pnpm test', expectOutput: 'passed' }, covers: [0] },
    { id: 'docs', text: 'Docs are clear', check: { kind: 'rubric', rubric: 'A newcomer can follow them' }, covers: [1] },
  ],
})

const run = (criterion: string, exitCode: number | null, output: string, timedOut = false): CodeRun => ({ criterion, command: 'x', exitCode, output, timedOut })
const pass = (criterion: string, reproduction?: { command: string, observed: string }) => ({ criterion, result: 'pass' as const, evidence: 'looks right', ...reproduction ? { reproduction } : {} })
const verdict = (...items: ReturnType<typeof pass>[]) => ({ items })

describe('code-first verdicts', () => {
  it('passes only when the command met its threshold and the rubric pass reproduced', () => {
    const j = judge({ kind: 'verdict', contract, requesterCriteria: 2, verdict: verdict(pass('tests'), pass('docs', { command: 'Get-Content README.md', observed: 'Setup' })), code: [run('tests', 0, '12 passed')], reproductions: [run('docs', 0, '# Setup\n...')] })
    expect(j).toMatchObject({ result: 'pass', criteria: [{ criterion: 'tests', result: 'pass' }, { criterion: 'docs', result: 'pass' }] })
  })

  it('the checker cannot pass a command criterion whose run failed (exit code, output, timeout, not run)', () => {
    const docs = pass('docs', { command: 'c', observed: '' })
    const repro = [run('docs', 0, '')]
    const cases: Array<[CodeRun[], RegExp]> = [
      [[run('tests', 1, '12 passed')], /exit 1/],
      [[run('tests', 0, '3 failed')], /lacks "passed".*code decides/],
      [[run('tests', null, '', true)], /timed out/],
      [[], /did not run/],
    ]
    for (const [code, reason] of cases) {
      const j = judge({ kind: 'verdict', contract, requesterCriteria: 2, verdict: verdict(pass('tests'), docs), code, reproductions: repro })
      expect(j.result).toBe('fail')
      expect(j.criteria[0]).toMatchObject({ criterion: 'tests', result: 'fail', reason: expect.stringMatching(reason) })
    }
  })

  it('a checker fail stands even when the command passed', () => {
    const j = judge({ kind: 'verdict', contract, requesterCriteria: 2, verdict: { items: [{ criterion: 'tests', result: 'fail', evidence: 'the tests assert nothing' }, pass('docs', { command: 'c', observed: '' })] }, code: [run('tests', 0, 'passed')], reproductions: [run('docs', 0, '')] })
    expect(j.criteria[0]).toMatchObject({ result: 'fail', reason: 'the tests assert nothing' })
  })

  it('a rubric pass without a reproduction, or one that does not reproduce, or no verdict at all, is a fail', () => {
    const base = { kind: 'verdict' as const, contract, requesterCriteria: 2, code: [run('tests', 0, 'passed')] }
    expect(judge({ ...base, verdict: verdict(pass('tests'), pass('docs')), reproductions: [] }).criteria[1]).toMatchObject({ result: 'fail', reason: 'a pass without a reproduction' })
    expect(judge({ ...base, verdict: verdict(pass('tests'), pass('docs', { command: 'type x', observed: 'Setup' })), reproductions: [run('docs', 0, 'nothing here')] }).criteria[1]).toMatchObject({ result: 'fail', reason: expect.stringMatching(/did not reproduce/) })
    expect(judge({ ...base, verdict: verdict(pass('tests'), pass('docs', { command: 'type x', observed: '' })), reproductions: [run('docs', 1, '')] }).criteria[1]).toMatchObject({ result: 'fail' })
    expect(judge({ ...base, verdict: verdict(pass('tests')), reproductions: [] }).criteria[1]).toMatchObject({ result: 'fail', reason: 'the checker gave no verdict' })
  })

  it('a sign-off fails when a requester criterion is not covered, even if the checker approved every criterion', () => {
    const narrow = BatonContractSchema.parse({ criteria: [{ id: 'tests', text: 'Tests pass', check: { kind: 'command', command: 'pnpm test' }, covers: [0] }] })
    const j = judge({ kind: 'signoff', contract: narrow, requesterCriteria: 2, verdict: verdict(pass('tests')), code: [], reproductions: [] })
    expect(j).toMatchObject({ result: 'fail', uncovered: [1], criteria: [{ result: 'pass' }] })
    expect(judge({ kind: 'signoff', contract, requesterCriteria: 2, verdict: verdict(pass('tests'), pass('docs')), code: [], reproductions: [] }).result).toBe('pass')
  })
})

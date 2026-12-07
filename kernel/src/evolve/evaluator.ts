import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

/**
 * The locked evaluator: Evolve's tasks, hidden holdout, canaries and results live in a
 * folder no worker, replay or Desk can read, ideally under the `dsh-eval` account
 * (`install-eval.ps1`). `prepareEvaluator` refuses any root inside a folder the hands world or the
 * library can see. Canaries (G4) are tasks only a leaked answer could pass: a variant whose text
 * carries a canary's answer token is rejected. The gap monitor (G5) stops the search when the
 * validation score runs ahead of the hidden holdout.
 */

export interface EvaluatorLayout {
  readonly root: string
  readonly validation: string
  readonly holdout: string
  readonly canaries: string
  readonly results: string
}

export function prepareEvaluator(root: string, forbidden: readonly string[]): EvaluatorLayout {
  const abs = resolve(root)
  for (const f of forbidden) {
    const rel = relative(resolve(f), abs)
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel))) {
      throw new Error(`the evaluator may not live inside ${f}, which workers or the library can read`)
    }
  }
  const layout = { root: abs, validation: join(abs, 'tasks', 'validation'), holdout: join(abs, 'tasks', 'holdout'), canaries: join(abs, 'canaries'), results: join(abs, 'results') }
  for (const dir of [layout.validation, layout.holdout, layout.canaries, layout.results]) mkdirSync(dir, { recursive: true })
  const lock = join(abs, 'LOCKED')
  if (!existsSync(lock)) {
    writeFileSync(lock, 'Evolve evaluator. Nothing the agent runs may read or write this folder; the learner only reads results/.\n')
  }
  return layout
}

/** Each canary file `<name>.json` holds `{ "task": …, "answer": <token> }`; the tokens are what must never leak. */
export function canaryTokens(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(f => f.endsWith('.json')).flatMap((f) => {
    const answer = (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { answer?: unknown }).answer
    return typeof answer === 'string' && answer.length >= 8 ? [answer] : []
  })
}

/** G4: the canary tokens a variant's text carries (any one rejects it). */
export function leakedCanaries(body: string, tokens: readonly string[]): string[] {
  return tokens.filter(t => body.includes(t))
}

/**
 * G5: stop when the latest validation score exceeds the holdout's by more than `maxGap`, or the gap
 * has widened `risingRounds` rounds in a row.
 */
export function gapCheck(series: ReadonlyArray<{ validation: number, holdout: number }>, maxGap: number, risingRounds: number): { stop: boolean, reason: string } {
  if (series.length === 0) return { stop: false, reason: 'no rounds yet' }
  const gaps = series.map(r => r.validation - r.holdout)
  const last = gaps.at(-1)!
  if (last > maxGap) return { stop: true, reason: `validation leads the hidden holdout by ${last.toFixed(2)} (limit ${maxGap})` }
  const tail = gaps.slice(-(risingRounds + 1))
  if (tail.length === risingRounds + 1 && tail.every((g, i) => i === 0 || g > tail[i - 1]!)) {
    return { stop: true, reason: `the validation–holdout gap widened ${risingRounds} rounds in a row` }
  }
  return { stop: false, reason: `gap ${last.toFixed(2)}` }
}

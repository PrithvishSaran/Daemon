import { randomUUID } from 'node:crypto'
import type { CodeRun } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import { codePasses } from '../tickets/judge.ts'
import type { Campaign } from '../tickets/campaign.ts'

/**
 * Worker-requested runs of a signed contract's command criteria. dsh's
 * sandbox in a worker cannot start some child processes, so `baton_run` asks the host to run the
 * criterion exactly as the checker will: through the hands daemon's `exec`, in the Ticket's
 * worktree. Only commands frozen in a signed contract can run, never one the worker writes. The
 * queue lives in memory: a run is answered within one HTTP call, and a kernel restart fails that
 * call, which the worker may repeat.
 */

export interface PendingRun {
  readonly runId: string
  readonly ticketId: string
  readonly criterion: string
  readonly command: string
  readonly timeoutSeconds: number
}

export type RunAnswer = { readonly run: CodeRun, readonly passes: boolean } | { readonly error: string, readonly status: 400 | 409 | 504 }

/** Under the worker's HTTP client's header timeout (undici: 300 s); longer checks are the checker's. */
export const MAX_RUN_SECONDS = 240
const MAX_RUNS_PER_LEG = 20
const CLAIM_GRACE_MS = 30_000

interface Waiting extends PendingRun {
  readonly leg: number
  claimed: boolean
  readonly resolve: (answer: RunAnswer) => void
  readonly timer: NodeJS.Timeout
}

export class Runs {
  private readonly campaign: Campaign
  private readonly ledger: Ledger
  private readonly waiting = new Map<string, Waiting>()
  private readonly perLeg = new Map<string, number>()

  constructor(deps: { campaign: Campaign, ledger: Ledger }) {
    this.campaign = deps.campaign
    this.ledger = deps.ledger
  }

  request(ticketId: string, leg: number, body: unknown): Promise<RunAnswer> {
    const criterionId = typeof (body as { criterion?: unknown } | null)?.criterion === 'string' ? (body as { criterion: string }).criterion : null
    if (criterionId === null) return Promise.resolve({ error: 'name the contract criterion to run: { "criterion": "<id>" }', status: 400 })
    const contract = this.campaign.contract(ticketId)
    if (!contract?.signed) return Promise.resolve({ error: 'only a signed contract\'s criteria can run; the sign-off comes after the planner leg', status: 409 })
    const criterion = contract.body.criteria.find(c => c.id === criterionId)
    if (!criterion || criterion.check.kind !== 'command') {
      const commands = contract.body.criteria.filter(c => c.check.kind === 'command').map(c => c.id)
      return Promise.resolve({ error: `"${criterionId}" is not a command criterion of the signed contract (command criteria: ${commands.join(', ') || 'none'})`, status: 400 })
    }
    if ([...this.waiting.values()].some(w => w.ticketId === ticketId)) return Promise.resolve({ error: 'a run for this Ticket is already in progress', status: 409 })
    const key = `${ticketId}:${leg}`
    const used = this.perLeg.get(key) ?? 0
    if (used >= MAX_RUNS_PER_LEG) return Promise.resolve({ error: `this leg already used its ${MAX_RUNS_PER_LEG} runs`, status: 409 })
    this.perLeg.set(key, used + 1)

    const check = criterion.check
    const timeoutSeconds = Math.min(check.timeoutSeconds, MAX_RUN_SECONDS)
    const runId = randomUUID()
    this.ledger.append({ kind: 'baton.run', actor: 'worker', subject: ticketId, data: { leg, criterion: criterionId, runId } })
    return new Promise<RunAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(runId)
        resolve({ error: 'the host did not answer the run in time (is the relay running?)', status: 504 })
      }, timeoutSeconds * 1000 + CLAIM_GRACE_MS)
      timer.unref()
      this.waiting.set(runId, {
        runId, ticketId, leg, criterion: criterionId, command: check.command, timeoutSeconds, claimed: false, timer,
        resolve: (answer) => {
          clearTimeout(timer)
          this.waiting.delete(runId)
          resolve(answer)
        },
      })
    })
  }

  /** The relay takes unclaimed runs; each is handed out once. */
  claim(max: number): PendingRun[] {
    const out: PendingRun[] = []
    for (const w of this.waiting.values()) {
      if (out.length >= max) break
      if (w.claimed) continue
      w.claimed = true
      out.push({ runId: w.runId, ticketId: w.ticketId, criterion: w.criterion, command: w.command, timeoutSeconds: w.timeoutSeconds })
    }
    return out
  }

  /** The relay's result, judged by the criterion's threshold as the checker's code run would be. */
  complete(runId: string, result: Omit<CodeRun, 'criterion' | 'command'> | { error: string }): boolean {
    const w = this.waiting.get(runId)
    if (!w) return false
    if ('error' in result) {
      w.resolve({ error: `the run failed to start: ${result.error.slice(0, 500)}`, status: 504 })
      return true
    }
    const run: CodeRun = { criterion: w.criterion, command: w.command, ...result }
    const criterion = this.campaign.contract(w.ticketId)?.body.criteria.find(c => c.id === w.criterion)
    w.resolve({ run, passes: criterion !== undefined && codePasses(criterion, run) })
    return true
  }
}

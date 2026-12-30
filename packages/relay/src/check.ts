import { type CodeRun, workBaseExpr } from '@daemon/contract'
import { HandsClient } from '@daemon/core'
import { type AcpSession, handsRoute, openAcp } from './acp.ts'
import { placeOf } from './place.ts'
import { checkerPrompt } from './checker-prompt.ts'
import { type LegDeps, describe } from './leg.ts'

/**
 * One checker run. Code first: the contract's command criteria run in the hands world
 * before any model sees anything. Then a fresh checker session on the same route at the checker's
 * effort, with its own bearer and only `checker_verdict`. Then code re-runs every reproduction the
 * checker offered for a pass. The kernel judges (`checks.complete`). A host shutdown leaves the
 * check open; it runs again from the start after the restart.
 */

const REPRODUCTION_SECONDS = 120

/** A worker's `baton_run`: the signed criterion's command, run as the checker's code run is. */
export async function runRequested(deps: LegDeps, run: { runId: string, ticketId: string, command: string, timeoutSeconds: number }): Promise<void> {
  let result: { exitCode: number | null, output: string, timedOut: boolean } | { error: string }
  try {
    const hands = await HandsClient.connect((await placeOf(deps, run.ticketId)).target)
    try {
      const r = await hands.exec({ ticketId: run.ticketId, cwd: await hands.workLocate(run.ticketId), command: run.command, timeoutSeconds: run.timeoutSeconds })
      result = { exitCode: r.exitCode, output: r.output.slice(-16 * 1024), timedOut: r.timedOut }
    } finally {
      hands.close()
    }
  } catch (e) {
    result = { error: (e instanceof Error ? e.message : String(e)).slice(0, 2000) }
  }
  await deps.kernel.call('runs.complete', { runId: run.runId, ...result }).catch(() => {})
}

export async function runCheck(deps: LegDeps, checkId: string, signal: AbortSignal): Promise<void> {
  const { input, bearer } = await deps.kernel.call('checks.start', { checkId })
  const { policy } = await deps.kernel.call('policy.current', {})
  const place = await placeOf(deps, input.ticketId)
  const { platform } = place
  const code: CodeRun[] = []
  const reproductions: CodeRun[] = []
  let head: string | null = null
  let error: string | undefined
  let acp: AcpSession | undefined
  const hands = await HandsClient.connect(place.target)
  const work = await hands.workLocate(input.ticketId)
  const run = async (criterion: string, command: string, timeoutSeconds: number): Promise<CodeRun> => {
    const r = await hands.exec({ ticketId: input.ticketId, cwd: work, command, timeoutSeconds })
    return { criterion, command, exitCode: r.exitCode, output: r.output.slice(-16 * 1024), timedOut: r.timedOut }
  }
  try {
    head = (await run('head', 'git rev-parse HEAD', 30)).output.trim().slice(0, 64) || null
    let changes = ''
    if (input.kind === 'verdict') {
      if (input.contract.body.init) await run('init', input.contract.body.init, 600)
      for (const c of input.contract.body.criteria) {
        if (c.check.kind === 'command') code.push(await run(c.id, c.check.command, c.check.timeoutSeconds))
      }
      const base = workBaseExpr(platform)
      changes = (await run('changes', `git log --oneline -30; git diff --stat ${base} HEAD`, 60)).output
    }
    const brief = await deps.kernel.call('brief.for', { ticketId: input.ticketId, session: `check-${input.bearerLeg}`, role: 'checker' })
    acp = await openAcp(deps, {
      ticketId: input.ticketId, session: `check-${input.bearerLeg}`, cwd: work, bearer, role: 'checker', brokerRole: 'checker', ...handsRoute(policy, 'checker'), place,
    })
    const deadline = new Promise<'timeout'>(resolve => setTimeout(resolve, policy.tickets.legMinutes * 60_000, 'timeout').unref())
    const aborted = new Promise<'aborted'>(resolve => signal.addEventListener('abort', () => resolve('aborted'), { once: true }))
    const turn = acp.connection.prompt({ sessionId: acp.sessionId, prompt: [{ type: 'text', text: checkerPrompt(input, code, changes, brief.text) }] }).then(() => 'idle' as const, (e: unknown) => ({ error: describe(e) }))
    const outcome = await Promise.race([turn, acp.exited, deadline, aborted])
    if (outcome === 'aborted') return
    if (outcome !== 'idle') error = typeof outcome === 'object' ? outcome.error : `the checker session ${outcome === 'exited' ? 'exited' : 'ran out of time'}`
    const { verdict } = await deps.kernel.call('checks.verdict', { checkId })
    for (const item of verdict?.items ?? []) {
      if (item.result === 'pass' && item.reproduction) reproductions.push(await run(item.criterion, item.reproduction.command, REPRODUCTION_SECONDS))
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  } finally {
    await acp?.close()
    hands.close()
  }
  if (signal.aborted) return
  await deps.kernel.call('checks.complete', { checkId, head, code, reproductions, ...error === undefined ? {} : { error: error.slice(0, 2000) } })
}

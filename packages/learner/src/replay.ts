import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ModelBroker } from '@daemon/broker'
import type { HandsPaths, LearnerPolicy, MethodResult } from '@daemon/contract'
import { isHoldout, WORK_BASE_REF } from '@daemon/contract'
import { HandsClient, type KernelClient } from '@daemon/core'
import { openAcp } from '@daemon/relay/acp'

/**
 * Replays on the host. A source Ticket's worktree is frozen as a bare clone
 * at its recorded starting commit under `learn/replays/` (or `learn/eval/replays/` when held out). One arm is
 * one fresh hands-world ACP child in a throwaway clone under the hands tickets folder: no baton,
 * no Ticket, no network beyond the egress proxy (which has no bearer for it, so none), its model use
 * the learner's. The `with` arm has the candidate as a project skill (`.agents/skills/<name>`), which
 * dsh's own skill provider shows it; the `without` arm does not. Code runs the replay's checks.
 */

export type ReplaySourceView = MethodResult<'learner.replaySources'>['sources'][number]

export interface Replay {
  readonly site: string | null
  readonly taskClass: string
  readonly replayId: string
  readonly request: string
  readonly repoPath: string
  readonly baseCommit: string
  readonly checks: ReplaySourceView['checks']
}

export interface SkillUnderTest {
  readonly name: string
  readonly description: string
  readonly body: string
}

export interface ArmResult {
  readonly passed: boolean
  readonly checks: Array<{ id: string, exitCode: number | null, output: string, met: boolean }>
  readonly ms: number
}

export interface ReplayDeps {
  readonly kernel: KernelClient
  readonly hands: HandsPaths
  readonly broker: ModelBroker
  readonly endpoints: { readonly batonUrl: string, readonly proxyUrl: string }
}

// Replays share the app host with live chats. Leave the event loop free during clones and checkout.
const runGit = promisify(execFile)
async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await runGit('git', ['-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true, encoding: 'utf8' })
  return stdout.trim()
}

/** Freezes one source Ticket's worktree and records it. Returns null when the worktree is gone. */
export async function freeze(deps: Pick<ReplayDeps, 'kernel' | 'hands'>, learnDir: string, source: ReplaySourceView, policy: LearnerPolicy): Promise<string | null> {
  const worktree = join(deps.hands.ticketsDir, source.ticketId, 'work')
  if (!existsSync(join(worktree, '.git'))) return null
  const holdout = isHoldout(source.ticketId, policy.holdoutShare)
  const repoPath = join(holdout ? join(policy.evalDir ?? join(learnDir, 'eval'), 'replays') : join(learnDir, 'replays'), source.ticketId, 'repo.git')
  await rm(repoPath, { recursive: true, force: true })
  await mkdir(join(repoPath, '..'), { recursive: true })
  await git(['clone', '--quiet', '--bare', worktree, repoPath])
  // A clone omits custom refs. Keep the actual task baseline reachable even after a history rewrite.
  const recorded = (await git(['for-each-ref', '--format=%(refname)', WORK_BASE_REF], worktree)).split('\n').includes(WORK_BASE_REF)
  if (recorded) await git(['fetch', '--quiet', 'origin', WORK_BASE_REF + ':' + WORK_BASE_REF], repoPath)
  const baseCommit = recorded
    ? await git(['rev-parse', WORK_BASE_REF + '^{commit}'], repoPath)
    : (await git(['rev-list', '--max-parents=0', 'HEAD'], repoPath)).split('\n')[0]!
  const { replayId } = await deps.kernel.call('learner.replayAdd', { ticketId: source.ticketId, baseCommit, repoPath, project: basename(worktree), holdout })
  return replayId
}

/** A UUIDv7-shaped id, as the hands daemon expects of a Ticket folder. */
function runFolderId(): string {
  const hex = randomBytes(16).toString('hex')
  const ms = Date.now().toString(16).padStart(12, '0').slice(-12)
  return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7${hex.slice(0, 3)}-${'89ab'[Number.parseInt(hex[3]!, 16) % 4]}${hex.slice(4, 7)}-${hex.slice(7, 19)}`
}

export function replayPrompt(request: string): string {
  return [
    'You are replaying a past task in this folder, which is a git repository at the point the task started.',
    '',
    request,
    '',
    'Do the work in this folder now, with the tools you have. When it is done, stop.',
  ].join('\n')
}

/** One arm: clone, (skill), one ACP prompt under a wall-time limit, then the checks by code. The clone is always removed. */
export async function runArm(deps: ReplayDeps, replay: Replay, skill: SkillUnderTest | null, options: { effort: string, minutes: number, model: string }): Promise<ArmResult> {
  const started = Date.now()
  const runId = runFolderId()
  const folder = join(deps.hands.ticketsDir, runId)
  const cwd = join(folder, 'work')
  try {
    await mkdir(folder, { recursive: true })
    await git(['clone', '--quiet', replay.repoPath, cwd])
    await git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', replay.baseCommit], cwd)
    if (skill) {
      const dir = join(cwd, '.agents', 'skills', skill.name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`)
    }
    const session = await openAcp(deps, {
      ticketId: runId, session: 'leg-1', cwd, bearer: randomBytes(16).toString('hex'), role: 'replay', brokerRole: 'learner', effort: options.effort, model: options.model,
      taskClass: replay.taskClass, site: replay.site ?? undefined,
    })
    try {
      const prompt = session.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: replayPrompt(replay.request) }] })
      let timer: NodeJS.Timeout | undefined
      const timedOut = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), options.minutes * 60_000) })
      try {
        const outcome = await Promise.race([prompt, session.exited, timedOut])
        if (outcome === 'timeout') {
          void session.connection.cancel({ sessionId: session.sessionId }).catch(() => {})
          throw new Error('Replay timed out')
        }
        if (outcome === 'exited') throw new Error('Replay worker exited before completing the turn')
        if (outcome.stopReason !== 'end_turn') throw new Error('Replay interrupted: ' + outcome.stopReason)
      } finally {
        clearTimeout(timer)
      }
    } finally {
      await session.close()
    }
    const hands = await HandsClient.connect(deps.hands)
    try {
      const checks: ArmResult['checks'] = []
      for (const check of replay.checks) {
        const run = await hands.exec({ ticketId: runId, cwd, command: check.command, timeoutSeconds: check.timeoutSeconds })
        const met = !run.timedOut && run.exitCode === check.expectExit && (check.expectOutput === undefined || run.output.includes(check.expectOutput))
        checks.push({ id: check.id, exitCode: run.exitCode, output: run.output.slice(-2000), met })
      }
      return { passed: checks.every(c => c.met), checks, ms: Date.now() - started }
    } finally {
      hands.close()
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
    await rm(join(deps.hands.homesDir, runId), { recursive: true, force: true, maxRetries: 5 })
  }
}

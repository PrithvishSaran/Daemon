import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ModelBroker } from '@daemon/broker'
import type { HandsPaths, LearnerPolicy, MethodResult } from '@daemon/contract'
import { isHoldout } from '@daemon/contract'
import { HandsClient, type KernelClient } from '@daemon/core'
import { openAcp } from '@daemon/relay/acp'

/**
 * Replays on the host. A source Ticket's worktree is frozen as a bare clone
 * of its first commit under `learn/replays/` (or `learn/eval/replays/` when held out). One arm is
 * one fresh hands-world ACP child in a throwaway clone under the hands tickets folder: no baton,
 * no Ticket, no network beyond the egress proxy (which has no bearer for it, so none), its model use
 * the learner's. The `with` arm has the candidate as a project skill (`.agents/skills/<name>`), which
 * dsh's own skill provider shows it; the `without` arm does not. Code runs the replay's checks.
 */

export type ReplaySourceView = MethodResult<'learner.replaySources'>['sources'][number]

export interface Replay {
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

const git = (args: string[], cwd?: string) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).toString().trim()

/** Freezes one source Ticket's worktree and records it. Returns null when the worktree is gone. */
export async function freeze(deps: Pick<ReplayDeps, 'kernel' | 'hands'>, learnDir: string, source: ReplaySourceView, policy: LearnerPolicy): Promise<string | null> {
  const worktree = join(deps.hands.ticketsDir, source.ticketId, 'work')
  if (!existsSync(join(worktree, '.git'))) return null
  const holdout = isHoldout(source.ticketId, policy.holdoutShare)
  const repoPath = join(holdout ? join(policy.evalDir ?? join(learnDir, 'eval'), 'replays') : join(learnDir, 'replays'), source.ticketId, 'repo.git')
  rmSync(repoPath, { recursive: true, force: true })
  mkdirSync(join(repoPath, '..'), { recursive: true })
  git(['clone', '--quiet', '--bare', worktree, repoPath])
  const baseCommit = git(['rev-list', '--max-parents=0', 'HEAD'], repoPath).split('\n')[0]!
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
export async function runArm(deps: ReplayDeps, replay: Replay, skill: SkillUnderTest | null, options: { effort: string, minutes: number }): Promise<ArmResult> {
  const started = Date.now()
  const runId = runFolderId()
  const folder = join(deps.hands.ticketsDir, runId)
  const cwd = join(folder, 'work')
  try {
    mkdirSync(folder, { recursive: true })
    git(['clone', '--quiet', replay.repoPath, cwd])
    git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', replay.baseCommit], cwd)
    if (skill) {
      const dir = join(cwd, '.agents', 'skills', skill.name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`)
    }
    const session = await openAcp(deps, {
      ticketId: runId, session: 'leg-1', cwd, bearer: randomBytes(16).toString('hex'), role: 'replay', brokerRole: 'learner', effort: options.effort,
    })
    try {
      const prompt = session.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: replayPrompt(replay.request) }] })
      let timer: NodeJS.Timeout | undefined
      const timedOut = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), options.minutes * 60_000) })
      const outcome = await Promise.race([prompt.then(() => 'done' as const, () => 'error' as const), session.exited, timedOut])
      clearTimeout(timer)
      if (outcome === 'timeout') await session.connection.cancel({ sessionId: session.sessionId }).catch(() => {})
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
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
    rmSync(join(deps.hands.homesDir, runId), { recursive: true, force: true, maxRetries: 5 })
  }
}

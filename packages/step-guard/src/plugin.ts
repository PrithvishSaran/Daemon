import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DEFAULT_LIMITS, type GuardLimits, StepWatch, type Verdict, describe } from './watch.ts'

/**
 * The runaway-step guard, for every agent of the host it is mounted in (it registers no tools, only
 * listeners): a model reply that streams too long, grows too large or loops is cancelled with a
 * recorded reason, and the agent gets a follow-up turn saying what happened and to continue in smaller
 * steps. At most `followups` such turns per agent per hour; after that it only stops and says so.
 *
 * It also refuses `workflow` to a delegated agent (a workflow's child or a subagent). A workflow's
 * children run on their parent's preset, so they have the tool too, and dsh's subagent depth limit
 * does not cover it: each could start another run of up to 6 at once, without end.
 */

export const name = 'daemon-step-guard'

export interface GuardConfig extends Partial<GuardLimits> {
  /** Follow-up turns per agent per hour before the guard only stops (default 2). */
  readonly followups?: number
}

interface Agent {
  cancel(cause: { kind: 'hook', reason: string }, options?: { keepInbox?: boolean }): void
  whenIdle(): Promise<void>
  followup(message: unknown): void
}

type Frame =
  | { type: 'start', attemptId: string }
  | { type: 'chunk', attemptId: string, chunk: { type: string, text?: string, argumentsDelta?: string } }
  | { type: 'end', attemptId: string }

type Decision = { kind: 'allow' | 'cancel' } | { kind: 'deny', reason: string } | { kind: 'ask', reason?: string }

/** What dsh stamps on a delegated agent: the session header's depth (durable) and the run's option. */
interface Caller {
  readonly session?: { readonly header?: { readonly delegationDepth?: number } }
  readonly options?: { readonly subagentDepth?: number }
}

interface Host {
  on(event: 'agent/assistant-stream', listener: (payload: { agent: Agent, frame: Frame }) => void): () => void
  on(event: 'tools/pre-execute', listener: (exec: { name: string, agent?: Caller }, next: () => Promise<Decision>) => Promise<Decision>): () => void
  effect(body: () => () => void, label?: string): void
}

const NOTE_KIND = 'daemon-step-guard'
const NESTED_WORKFLOW = 'workflow runs only from a top-level chat or worker; this agent is already part of a workflow or a subagent. Do this part of the work yourself, with your own tools.'

function depthOf(agent: Caller | undefined): number {
  return Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0)
}

export function guardNote(verdict: Verdict, last: boolean): string {
  const what = describe(verdict)
  if (last) return `daemon's step guard stopped your last reply: ${what}. This happened several times in the last hour, so the work is paused. Tell the owner in a few lines what you were doing and what blocks you; do not retry the same way.`
  return [
    `daemon's step guard stopped your last reply: ${what}.`,
    'Do not write large content inline in one reply. Continue the task in smaller steps: if you have a shell, write a short script that produces the data or file, run it, and check its output; otherwise split the work into several small files or shorter replies.',
    'If you cannot continue that way, say what blocks you.',
  ].join(' ')
}

export function apply(ctx: unknown, config: GuardConfig = {}): void {
  const host = ctx as Host
  const watch = new StepWatch({ ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(config).filter(([k]) => k in DEFAULT_LIMITS)) })
  const followups = config.followups ?? 2
  const agentOf = new Map<string, Agent>()
  const trips = new WeakMap<Agent, number[]>()

  const stop = (agent: Agent, verdict: Verdict) => {
    const now = Date.now()
    const recent = (trips.get(agent) ?? []).filter(t => now - t < 3_600_000)
    recent.push(now)
    trips.set(agent, recent)
    const last = recent.length > followups
    agent.cancel({ kind: 'hook', reason: `daemon step guard: ${describe(verdict)}` }, { keepInbox: true })
    const note = createUserMessage({
      content: [{ type: 'text', text: guardNote(verdict, last) }],
      source: { kind: NOTE_KIND, form: 'notice', sections: [{ name: NOTE_KIND, text: describe(verdict) }] },
    } as never)
    // The follow-up waits for the cancelled turn to settle; a disposed agent simply never gets it.
    void agent.whenIdle().then(() => agent.followup(note)).catch(() => {})
  }

  host.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'start') {
      watch.start(frame.attemptId, Date.now())
      agentOf.set(frame.attemptId, agent)
    } else if (frame.type === 'end') {
      watch.end(frame.attemptId)
      agentOf.delete(frame.attemptId)
    } else {
      const text = frame.chunk.type === 'text-delta' ? frame.chunk.text ?? '' : frame.chunk.type === 'tool-call-delta' ? frame.chunk.argumentsDelta ?? '' : ''
      const verdict = text === '' ? null : watch.add(frame.attemptId, text, Date.now())
      if (verdict !== null) stop(agent, verdict)
    }
  })

  host.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'workflow' && depthOf(exec.agent) > 0) return { kind: 'deny', reason: NESTED_WORKFLOW }
    return next()
  })

  host.effect(() => {
    const timer = setInterval(() => {
      for (const { attempt, verdict } of watch.tick(Date.now())) {
        const agent = agentOf.get(attempt)
        if (agent !== undefined) stop(agent, verdict)
      }
    }, 15_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'daemon-step-guard: clock')
}

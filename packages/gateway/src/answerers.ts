import type { KernelClient } from '@daemon/core'

/**
 * Chat answerers: dsh's `approval/request` and `user-questions/request` waterfalls,
 * answered by a person in chat. Each listener claims only requests from agents it serves (a Desk
 * session working on a Trigger) and passes everything else on. The kernel owns the question's life
 * (buttons, who may answer, expiry); these listeners only ask and wait. Every way of not getting a
 * clear yes (timeout, kernel down, a press by the wrong person) fails closed.
 *
 * Shapes follow `packages/interaction/user-approval/src/types.ts` and
 * `packages/interaction/user-questions/src/types.ts` in dsh.
 */

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface ApprovalRequestLike {
  readonly agent: { readonly id: string }
  readonly toolName: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string }
  readonly signal?: AbortSignal
}

export interface QuestionItemLike {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly options?: ReadonlyArray<{ readonly label: string }>
}

export interface QuestionRequestLike {
  readonly agent?: { readonly id: string }
  readonly questions: readonly QuestionItemLike[]
  readonly signal?: AbortSignal
}

export interface QuestionAnswerLike {
  answers: Array<{ id: string, selected: string[], custom?: string }>
}

/** The Trigger an agent is currently working on, or `undefined` if the agent is not ours. */
export type TriggerOf = (agentId: string) => { readonly triggerId: string } | undefined

export interface AnswererOptions {
  readonly approvalTimeoutSeconds: () => number
  readonly questionTimeoutSeconds: () => number
  readonly pollMs?: number
}

/** `question` items are capped at 80 words; leave room for the framing. */
const MAX_DETAIL_WORDS = 55

export function approvalAnswerer(kernel: KernelClient, triggerOf: TriggerOf, options: AnswererOptions) {
  let counter = 0
  return async (req: ApprovalRequestLike, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> => {
    const current = triggerOf(req.agent.id)
    if (!current) return next()
    const reason = words(req.displayReason?.en ?? req.reason ?? '', MAX_DETAIL_WORDS)
    const text = `Allow ${req.toolName}?${reason ? ` ${reason}` : ''}`
    try {
      const { questionId } = await kernel.call('questions.ask', {
        triggerId: current.triggerId, kind: 'approval', text, timeoutSeconds: options.approvalTimeoutSeconds(),
        options: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }],
        idempotencyKey: `approval:${current.triggerId}:${++counter}:${Date.now()}`,
      })
      const answer = await waitFor(kernel, questionId, req.signal, options.pollMs)
      if (answer === 'cancelled') return 'cancelled'
      if (answer.state !== 'answered') return 'unavailable'
      return answer.option === 'allow' ? 'allowed-once' : 'rejected'
    } catch {
      return 'unavailable'
    }
  }
}

export function questionAnswerer(kernel: KernelClient, triggerOf: TriggerOf, options: AnswererOptions) {
  let counter = 0
  return async (req: QuestionRequestLike, next: () => Promise<QuestionAnswerLike>): Promise<QuestionAnswerLike> => {
    const current = req.agent ? triggerOf(req.agent.id) : undefined
    if (!current) return next()
    const answers: QuestionAnswerLike['answers'] = []
    // One question at a time: the next is asked once the previous one is answered.
    for (const item of req.questions) {
      const labels = (item.options ?? []).slice(0, 8).map(o => o.label)
      const { questionId } = await kernel.call('questions.ask', {
        triggerId: current.triggerId, kind: 'question', allowText: true, timeoutSeconds: options.questionTimeoutSeconds(),
        text: [item.question, words(item.detail ?? '', MAX_DETAIL_WORDS)].filter(Boolean).join('\n'),
        options: labels.length > 0 ? labels.map((label, i) => ({ id: `o${i + 1}`, label: label.slice(0, 40) })) : [{ id: 'skip', label: 'Skip' }],
        idempotencyKey: `question:${current.triggerId}:${++counter}:${Date.now()}`,
      })
      const answer = await waitFor(kernel, questionId, req.signal, options.pollMs)
      if (answer === 'cancelled') throw new Error('the question was withdrawn')
      if (answer.state !== 'answered') throw new Error('nobody answered in time')
      if (answer.text !== null) answers.push({ id: item.id, selected: [], custom: answer.text })
      else if (answer.option === 'skip') answers.push({ id: item.id, selected: [] })
      else answers.push({ id: item.id, selected: [labels[Number(answer.option!.slice(1)) - 1]!] })
    }
    return { answers }
  }
}

async function waitFor(kernel: KernelClient, questionId: string, signal: AbortSignal | undefined, pollMs = 500) {
  for (;;) {
    if (signal?.aborted) {
      await kernel.call('questions.cancel', { questionId }).catch(() => {})
      return 'cancelled' as const
    }
    const status = await kernel.call('questions.status', { questionId })
    if (status.state !== 'open') return status
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

function words(text: string, max: number): string {
  const parts = text.trim().split(/\s+/).filter(Boolean)
  return parts.length <= max ? parts.join(' ') : `${parts.slice(0, max).join(' ')} …`
}

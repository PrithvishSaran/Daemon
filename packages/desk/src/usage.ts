import { type KernelClient, SendQueue } from '@daemon/core'

/**
 * Meters the model use of this host's sessions, memory Level 1's included: every settled `assistant/message` becomes a spend record. Workers are metered by the broker
 * and never run here. dsh's counts are disjoint (`inputTokens` is uncached
 * input only), so input is the sum of the three. A failed report never touches the conversation; one
 * made while the kernel is down is sent once it is back.
 */

interface SettledMessage {
  readonly usage?: { readonly inputTokens: number, readonly outputTokens: number, readonly cacheReadTokens?: number, readonly cacheWriteTokens?: number }
  readonly message?: { readonly source?: { readonly model?: string } }
}

export function deskUsageListener(kernel: Pick<KernelClient, 'call'>): (session: { readonly id: string }, event: { readonly type: string, readonly seq: number, readonly data: unknown }) => void {
  const queue = new SendQueue<Parameters<typeof kernel.call<'budget.record'>>[1]>(async (report) => {
    await kernel.call('budget.record', report)
  })
  return (session, event) => {
    // Memory Level 1's subagents (`memory-…`) are memory; the Router the router; the learner's reflections (`learn-…`) and Evolve's runs (`evolve-…`)
    // the learner. The rest is the owner talking to daemon: the Desk (`desk-…`), and the app's chats and their subagents, which have no prefix.
    const role = session.id.startsWith('memory-') ? 'memory' : session.id.startsWith('router-') ? 'router'
      : session.id.startsWith('learn-') || session.id.startsWith('evolve-') ? 'learner' : 'desk'
    if (event.type !== 'assistant/message') return
    const { usage, message } = event.data as SettledMessage
    const model = message?.source?.model
    if (!usage || !model) return
    const cached = usage.cacheReadTokens ?? 0
    queue.push({
      requestId: `${session.id}:${event.seq}`, role, model, source: session.id.startsWith('desk-') ? 'desk' : 'host',
      input: usage.inputTokens + cached + (usage.cacheWriteTokens ?? 0), cached, output: usage.outputTokens,
    })
  }
}

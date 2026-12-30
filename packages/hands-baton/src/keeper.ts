import { type BatonEndpoint, call } from './tools.ts'

/**
 * The context keeper inside a worker child. On successful `compaction/end` it tells the kernel
 * (which counts compactions per leg) and injects a message for the leg's next step: write the
 * durable facts with `baton_flush`. When the kernel says the leg has compacted enough times, the
 * message also says to finish the current task and hand off, so the next leg starts clean.
 */

export interface KeeperAgents {
  get(sessionId: string): { inject(message: { id: string, role: 'user', content: Array<{ type: 'text', text: string }>, source: Record<string, unknown> }): void } | undefined
}

export const FLUSH_TEXT = 'Your context was compacted. On your next step, call baton_flush with the durable facts you would otherwise lose: decisions, file paths, commands that worked, what is half-done and the next action. Then carry on.'
export const RESET_TEXT = 'This leg has compacted its context more than once: finish the current task only, commit, call baton_handoff with status "continue" (or "done"), and stop. The next leg starts fresh from the baton.'

export function compactionObserver(endpoint: BatonEndpoint, agents: KeeperAgents): (session: { readonly id: string, readonly header?: { readonly origin?: string } }, event: { readonly type: string, readonly data?: { readonly error?: unknown } }) => void {
  return (session, event) => {
    // The harness writes a start marker even for failed or cancelled summaries.
    if (event.type !== 'compaction/end' || event.data?.error !== undefined || session.header?.origin === 'subagent') return
    void (async () => {
      let reset = false
      try {
        ;({ reset } = await call(endpoint, 'compacted', {}, AbortSignal.timeout(10_000)) as { reset: boolean })
      } catch {
        // The kernel is unreachable: still ask for the flush; the relay's leg cap bounds the rest.
      }
      agents.get(session.id)?.inject({
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: reset ? `${FLUSH_TEXT}\n\n${RESET_TEXT}` : FLUSH_TEXT }],
        source: { kind: 'relay', form: 'notice', summary: reset ? 'context keeper: flush and hand off' : 'context keeper: flush after compaction' },
      })
    })()
  }
}

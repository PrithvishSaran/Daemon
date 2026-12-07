import type { SessionUpdate } from '@agentclientprotocol/sdk'

/**
 * What the watchdog sees of a session: the time of its last ACP update (primary
 * heartbeat) and the tool calls started but not yet finished (second signal).
 */
export class Activity {
  lastAt = Date.now()
  private readonly tools = new Set<string>()

  update(update: SessionUpdate): void {
    this.lastAt = Date.now()
    if (update.sessionUpdate === 'tool_call' && update.status !== 'completed' && update.status !== 'failed') this.tools.add(update.toolCallId)
    if (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) this.tools.delete(update.toolCallId)
  }

  /** A prompt was sent: the heartbeat counts from here, not from session start. */
  touch(): void {
    this.lastAt = Date.now()
  }

  get toolsInFlight(): number {
    return this.tools.size
  }
}

/**
 * The timer rung of the ladder: no ACP update for `stallMs` and no second signal (no
 * tool call in flight, no model stream open at the broker) is a stall. A long test command keeps a
 * tool in flight, so it is never a stall however quiet it is.
 */
export function isStalled(signals: { lastAt: number, toolsInFlight: number, streamsOpen: number, now: number, stallMs: number }): boolean {
  return signals.now - signals.lastAt >= signals.stallMs && signals.toolsInFlight === 0 && signals.streamsOpen === 0
}

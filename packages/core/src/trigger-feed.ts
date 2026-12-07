import type { HostTrigger } from '@daemon/contract'
import type { KernelClient } from './kernel-client.ts'

export type { HostTrigger }

/**
 * The host's side of the host link: heartbeats so the kernel knows it is up, claims explicit
 * Triggers, hands each to `handle` in order, and marks it delivered only after `handle` succeeds.
 * A Trigger whose handler failed (or whose host died) is offered again when its lease expires.
 * Once started, heartbeats also run on their own timer, so a slow handler never makes a live host
 * look down to the kernel (which acks waiting messages itself while the host is down).
 */
export class TriggerFeed {
  private readonly client: KernelClient
  private readonly handle: (trigger: HostTrigger) => Promise<void>
  private readonly pollMs: number
  private readonly heartbeatMs: number
  private timer: NodeJS.Timeout | undefined
  private beat: NodeJS.Timeout | undefined
  private lastHeartbeat = 0
  private stopped = false

  private readonly onError: (error: unknown, trigger: HostTrigger | undefined) => void

  constructor(
    client: KernelClient,
    handle: (trigger: HostTrigger) => Promise<void>,
    options: { pollMs?: number, heartbeatMs?: number, onError?: (error: unknown, trigger: HostTrigger | undefined) => void } = {},
  ) {
    this.client = client
    this.handle = handle
    this.pollMs = options.pollMs ?? 1000
    this.heartbeatMs = options.heartbeatMs ?? 2_000
    this.onError = options.onError ?? (() => {})
  }

  start(): void {
    this.stopped = false
    this.beat = setInterval(() => void this.heartbeat().catch(() => {}), Math.max(this.heartbeatMs, 500))
    void this.loop()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
    clearInterval(this.beat)
  }

  private async heartbeat(): Promise<void> {
    await this.client.call('host.heartbeat', {})
    this.lastHeartbeat = Date.now()
  }

  /** One round: heartbeat when due, claim, handle in order. Exposed for tests. */
  async poll(): Promise<number> {
    if (Date.now() - this.lastHeartbeat >= this.heartbeatMs) await this.heartbeat()
    const { triggers } = await this.client.call('triggers.claim', { max: 10 })
    for (const trigger of triggers) {
      try {
        await this.handle(trigger)
      } catch (error) {
        // Not delivered: the kernel offers it again when the claim's lease runs out.
        this.onError(error, trigger)
        throw error
      }
      await this.client.call('triggers.delivered', { triggerId: trigger.triggerId })
    }
    return triggers.length
  }

  private async loop(): Promise<void> {
    if (this.stopped) return
    try {
      await this.poll()
    } catch (error) {
      // A kernel restart or a failed handover; the next round tries again.
      if (!(error instanceof Error && /kernel connection closed/.test(error.message))) this.onError(error, undefined)
    }
    if (!this.stopped) this.timer = setTimeout(() => void this.loop(), this.pollMs)
  }
}

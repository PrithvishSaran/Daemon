import type { GatewayAdapter, GatewayPolicy } from '@daemon/contract'
import type { Outbox } from './outbox.ts'

/**
 * Drains the outbox through the adapters, one item at a time per drain. A drain already running
 * makes later calls no-ops, so items are never sent twice concurrently.
 */
export class OutboxSender {
  private readonly outbox: Outbox
  private readonly adapters: ReadonlyMap<string, GatewayAdapter>
  private readonly signal: AbortSignal
  private readonly sendTimeoutMs: number
  private draining = false

  /** A send still unanswered after `sendTimeoutMs` is given up and retried later: one hung platform must not hold every message. */
  constructor(outbox: Outbox, adapters: ReadonlyMap<string, GatewayAdapter>, signal: AbortSignal, sendTimeoutMs = 120_000) {
    this.outbox = outbox
    this.adapters = adapters
    this.signal = signal
    this.sendTimeoutMs = sendTimeoutMs
  }

  async drain(policy: GatewayPolicy['outbox']): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      for (let due = this.outbox.due(); due.length > 0 && !this.signal.aborted; due = this.outbox.due()) {
        for (const item of due) await this.sendOne(item, policy)
      }
    } finally {
      this.draining = false
    }
  }

  private async sendOne(item: ReturnType<Outbox['due']>[number], policy: GatewayPolicy['outbox']): Promise<void> {
    const adapter = this.adapters.get(item.platform)
    this.outbox.markSending(item.itemId)
    if (!adapter) {
      this.outbox.markAttemptFailed(item.itemId, `no adapter for ${item.platform}`, policy)
      return
    }
    try {
      const receipt = await adapter.send(item.message, AbortSignal.any([this.signal, AbortSignal.timeout(this.sendTimeoutMs)]))
      this.outbox.markSent(item.itemId, receipt.platformMessageId)
    } catch (error) {
      this.outbox.markAttemptFailed(item.itemId, error instanceof Error ? error.message : String(error), policy)
    }
  }
}

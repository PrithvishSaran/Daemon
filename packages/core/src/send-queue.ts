import { KernelError } from './kernel-client.ts'

/**
 * Host-side records sent to the kernel in order, for calls nobody waits on (memory capture, spend). A
 * record the kernel never answered (it is down or restarting) is sent again every `retryMs`; one it
 * refused (a `KernelError`) is dropped, since it would be refused again. The kernel must treat a
 * repeated record as one, as `memory.captureApp` (by source) and `budget.record` (by request id) do.
 * At most `limit` records wait; past that the oldest goes.
 */
export class SendQueue<T> {
  private readonly pending: T[] = []
  private readonly send: (item: T) => Promise<void>
  private readonly limit: number
  private readonly retryMs: number
  private draining = false
  private timer: NodeJS.Timeout | undefined

  constructor(send: (item: T) => Promise<void>, options: { limit?: number, retryMs?: number } = {}) {
    this.send = send
    this.limit = options.limit ?? 1000
    this.retryMs = options.retryMs ?? 2000
  }

  push(item: T): void {
    this.pending.push(item)
    if (this.pending.length > this.limit) this.pending.shift()
    void this.drain()
  }

  get waiting(): number {
    return this.pending.length
  }

  stop(): void {
    clearTimeout(this.timer)
    this.pending.length = 0
  }

  private async drain(): Promise<void> {
    if (this.draining || this.timer !== undefined) return
    this.draining = true
    try {
      while (this.pending.length > 0) {
        const item = this.pending[0]!
        try {
          await this.send(item)
        } catch (error) {
          if (!(error instanceof KernelError)) {
            this.timer = setTimeout(() => {
              this.timer = undefined
              void this.drain()
            }, this.retryMs)
            this.timer.unref()
            return
          }
        }
        // `limit` may have shifted it out while it was in flight.
        if (this.pending[0] === item) this.pending.shift()
      }
    } finally {
      this.draining = false
    }
  }
}

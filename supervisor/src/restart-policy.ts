/**
 * Restart with exponential backoff (5 s → 5 min); after `maxRestarts` restarts within `windowMs`,
 * stay down.
 */
const DAY_MS = 86_400_000

export class RestartPolicy {
  private readonly initialMs: number
  private readonly maxMs: number
  private readonly maxRestarts: number
  private readonly windowMs: number
  private restarts: number[] = []
  /** Every restart of the last day, for the kernel's `host` self-watch. */
  private day: number[] = []

  constructor(options: { initialMs: number, maxMs: number, maxRestarts: number, windowMs: number }) {
    this.initialMs = options.initialMs
    this.maxMs = options.maxMs
    this.maxRestarts = options.maxRestarts
    this.windowMs = options.windowMs
  }

  /** Delay before the next restart, or `null` to give up. Records the restart. */
  next(nowMs: number): number | null {
    this.restarts = this.restarts.filter(t => nowMs - t < this.windowMs)
    if (this.restarts.length >= this.maxRestarts) return null
    const delay = Math.min(this.initialMs * 2 ** this.restarts.length, this.maxMs)
    this.restarts.push(nowMs)
    this.day = [...this.day.filter(t => nowMs - t < DAY_MS), nowMs]
    return delay
  }

  get recentRestarts(): number {
    return this.restarts.length
  }

  /** When the restarts of the last day happened, oldest first. */
  restartsSince(nowMs: number): string[] {
    return this.day.filter(t => nowMs - t < DAY_MS).map(t => new Date(t).toISOString())
  }
}

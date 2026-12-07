/**
 * The kernel clock: ticks, reports liveness, and runs every registered listener on each
 * tick. A listener that throws is handed to `onError` and the rest still run: an uncaught throw here
 * would end the kernel, and the same condition would end it again at every restart.
 */
export class Clock {
  private readonly tickMs: number
  private readonly now: () => Date
  private readonly listeners: Array<(at: Date) => void> = []
  private timer: NodeJS.Timeout | undefined
  private last: Date | null = null
  private readonly onError: (error: unknown) => void

  constructor(tickMs: number, now: () => Date = () => new Date(), onError: (error: unknown) => void = () => {}) {
    this.tickMs = tickMs
    this.now = now
    this.onError = onError
  }

  get lastTickAt(): Date | null {
    return this.last
  }

  /** True when the clock has ticked within three intervals. */
  isLive(): boolean {
    return this.last !== null && this.now().getTime() - this.last.getTime() <= 3 * this.tickMs
  }

  onTick(listener: (at: Date) => void): void {
    this.listeners.push(listener)
  }

  start(): void {
    if (this.timer) return
    this.tick()
    this.timer = setInterval(() => this.tick(), this.tickMs)
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  private tick(): void {
    const at = this.now()
    this.last = at
    for (const listener of this.listeners) {
      try {
        listener(at)
      } catch (error) {
        try {
          this.onError(error)
        } catch {
          // Reporting failed too (a broken disk); the next tick tries again.
        }
      }
    }
  }
}

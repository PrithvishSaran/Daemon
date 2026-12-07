/**
 * Reconnect timing: 1 s doubling to 60 s with jitter, forever; after a wake, at most
 * 15 s apart for two minutes; a refused key, once every 15 minutes.
 */
export class Backoff {
  private attempt = 0
  private fastUntil = 0

  private readonly random: () => number

  constructor(random: () => number = Math.random) {
    this.random = random
  }

  /** The next wait in ms. */
  next(now: number): number {
    const base = Math.min(60_000, 1000 * 2 ** this.attempt)
    this.attempt = Math.min(this.attempt + 1, 6)
    const jittered = base / 2 + this.random() * (base / 2)
    return now < this.fastUntil ? Math.min(jittered, 15_000) : jittered
  }

  /** A link that came up: the next failure starts at 1 s again. */
  reset(): void {
    this.attempt = 0
  }

  /** The machine just woke: retry quickly for two minutes. */
  woke(now: number): void {
    this.attempt = 0
    this.fastUntil = now + 120_000
  }
}

export const REFUSED_KEY_RETRY_MS = 15 * 60_000

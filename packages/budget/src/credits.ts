import type { ModelPrice } from '@daemon/contract'

/** Token counts of one request or interval. `input` includes `cached`. */
export interface TokenUsage {
  readonly input: number
  readonly cached: number
  readonly output: number
}

/** Published credits for a usage: uncached × rate + cached × rate + output × rate, per million tokens. */
export function credits(usage: TokenUsage, price: ModelPrice): number {
  const uncached = Math.max(0, usage.input - usage.cached)
  return (uncached * price.uncached + usage.cached * price.cached + usage.output * price.output) / 1e6
}

/**
 * weekly-% = credits × s × weeklyPerPrimary, where `s` is primary-% of the 5-hour window
 * per credit and `weeklyPerPrimary` is the weekly window's size relative to it (0.156).
 */
export function weeklyPct(creditAmount: number, scale: number, weeklyPerPrimary: number): number {
  return creditAmount * scale * weeklyPerPrimary
}

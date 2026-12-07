import type { ModelPrice } from '@daemon/contract'
import type { CodexTokenEvent } from './codex-log.ts'
import { credits } from './credits.ts'

/** How much of the 5-hour window one solo stretch of one session used, and what it cost in credits. */
export interface Increment {
  readonly at: number
  /** UTC day, `YYYY-MM-DD`. */
  readonly day: string
  readonly model: string
  readonly primaryPct: number
  readonly inputMillions: number
  /** `null` when the model has no published price. */
  readonly credits: number | null
}

const MINUTE = 60_000
const MAX_GAP = 30 * MINUTE
const SOLO_MARGIN = 10 * MINUTE
const PRIMARY_WINDOW_MINUTES = 300

/**
 * Pairs consecutive events of the same session into increments that one session alone is
 * responsible for: same model, same 5-hour window, at most 30 minutes apart, counters only going
 * up, and no other session active within 10 minutes. Only Plus-plan readings count.
 */
export function soloIncrements(events: readonly CodexTokenEvent[], prices: Readonly<Record<string, ModelPrice>>): Increment[] {
  const usable = events
    .filter(e => e.planType === 'plus' && e.primaryWindowMinutes === PRIMARY_WINDOW_MINUTES)
    .toSorted((a, b) => a.at - b.at)
  const bySession = Map.groupBy(usable, e => e.file)
  const increments: Increment[] = []
  for (const session of bySession.values()) {
    for (let i = 1; i < session.length; i++) {
      const a = session[i - 1]!
      const b = session[i]!
      if (b.model !== a.model || b.at - a.at > MAX_GAP || Math.abs(b.primaryResetsAt - a.primaryResetsAt) > MAX_GAP) continue
      const delta = { pct: b.primaryUsedPct - a.primaryUsedPct, input: b.input - a.input, cached: b.cached - a.cached, output: b.output - a.output }
      if (delta.pct < 0 || delta.input < 0 || delta.cached < 0 || delta.output < 0) continue
      if (otherSessionActive(usable, a.file, a.at - SOLO_MARGIN, b.at + SOLO_MARGIN)) continue
      const price = prices[b.model]
      increments.push({
        at: a.at,
        day: new Date(a.at).toISOString().slice(0, 10),
        model: b.model,
        primaryPct: delta.pct,
        inputMillions: delta.input / 1e6,
        credits: price ? credits(delta, price) : null,
      })
    }
  }
  return increments.sort((x, y) => x.at - y.at)
}

function otherSessionActive(events: readonly CodexTokenEvent[], file: number, from: number, to: number): boolean {
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (events[mid]!.at < from) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < events.length && events[i]!.at <= to; i++) {
    if (events[i]!.file !== file) return true
  }
  return false
}

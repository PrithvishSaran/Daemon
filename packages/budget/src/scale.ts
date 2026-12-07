import type { Increment } from './increments.ts'

/**
 * The learned scale `s`: primary-% of the 5-hour window per published credit. Only
 * increments on models with a published price count.
 */

export interface DailyScale {
  readonly day: string
  /** `null` is the pooled scale across models. */
  readonly model: string | null
  readonly scale: number
  readonly credits: number
  readonly primaryPct: number
}

/** Days with fewer credits than this give too noisy a scale to use. */
const MIN_DAILY_CREDITS = 20
const MIN_POOLED_CREDITS = 50
const DAY_MS = 86_400_000

type Priced = Increment & { readonly credits: number }

function priced(increments: readonly Increment[]): Priced[] {
  return increments.filter((i): i is Priced => i.credits !== null)
}

function ratio(rows: readonly Priced[], minCredits: number): { scale: number, credits: number, primaryPct: number } | null {
  const creditSum = rows.reduce((sum, r) => sum + r.credits, 0)
  const pctSum = rows.reduce((sum, r) => sum + r.primaryPct, 0)
  return creditSum > minCredits ? { scale: pctSum / creditSum, credits: creditSum, primaryPct: pctSum } : null
}

/** Pooled scale per day, plus each model's own scale per day. */
export function dailyScales(increments: readonly Increment[]): DailyScale[] {
  const out: DailyScale[] = []
  for (const [day, rows] of Map.groupBy(priced(increments), i => i.day)) {
    const pooled = ratio(rows, MIN_DAILY_CREDITS)
    if (pooled) out.push({ day, model: null, ...pooled })
    for (const [model, modelRows] of Map.groupBy(rows, i => i.model)) {
      const own = ratio(modelRows, MIN_DAILY_CREDITS)
      if (own) out.push({ day, model, ...own })
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || (a.model ?? '').localeCompare(b.model ?? ''))
}

/** Σ primary-% / Σ credits over all given increments. */
export function pooledScale(increments: readonly Increment[]): number | null {
  return ratio(priced(increments), MIN_POOLED_CREDITS)?.scale ?? null
}

/** The admission scale: the largest daily pooled scale among the given increments. */
export function conservativeScale(increments: readonly Increment[]): number | null {
  const daily = dailyScales(increments).filter(d => d.model === null).map(d => d.scale)
  return daily.length > 0 ? Math.max(...daily) : null
}

/** Increments from the `windowDays` days strictly before `day`. */
export function trailingWindow(increments: readonly Increment[], day: string, windowDays: number): Increment[] {
  const dayMs = Date.parse(day)
  return increments.filter(i => i.day < day && dayMs - Date.parse(i.day) <= windowDays * DAY_MS)
}

/**
 * Models whose own scale drifts more than `driftPct` from the pooled scale, measured over at least
 * `minDays` days, get their own scale.
 */
export function ownModelScales(increments: readonly Increment[], driftPct: number, minDays: number): Map<string, number> {
  const pooled = pooledScale(increments)
  const own = new Map<string, number>()
  if (pooled === null) return own
  for (const [model, rows] of Map.groupBy(priced(increments), i => i.model)) {
    const scale = ratio(rows, MIN_POOLED_CREDITS)?.scale
    const days = new Set(rows.map(r => r.day)).size
    if (scale !== undefined && days >= minDays && Math.abs(scale / pooled - 1) * 100 > driftPct) own.set(model, scale)
  }
  return own
}

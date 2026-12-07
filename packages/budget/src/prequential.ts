import type { Policy } from '@daemon/contract'
import type { Increment } from './increments.ts'
import { conservativeScale, pooledScale, trailingWindow } from './scale.ts'

/**
 * Prequential check of the quota unit: each day's primary-% is predicted only from the
 * days before it, then compared with what the meter showed. Health is reported as WAPE, signed error
 * and the share of days under-predicted — never as total error, which hides cancelling errors.
 */

export type ScaleEstimator = (past: readonly Increment[]) => number | null

export const estimators = {
  pooled: pooledScale,
  conservative: conservativeScale,
} satisfies Record<string, ScaleEstimator>

export interface PrequentialResult {
  readonly days: number
  readonly actualPct: number
  readonly predictedPct: number
  readonly wapePct: number
  readonly signedErrorPct: number
  readonly underPredictedDays: number
  readonly underPredictedShare: number
  /** Most negative running total of (predicted − actual), in primary-% points. */
  readonly worstRunningPts: number
}

/** Days with less primary-% than this are skipped as too small to score. */
const MIN_DAY_PCT = 5

export function prequential(increments: readonly Increment[], estimate: ScaleEstimator, windowDays: number): PrequentialResult {
  let actualPct = 0
  let predictedPct = 0
  let absError = 0
  let days = 0
  let underPredictedDays = 0
  let running = 0
  let worstRunningPts = 0
  const allDays = [...new Set(increments.map(i => i.day))].sort()
  for (const day of allDays) {
    const today = increments.filter(i => i.day === day && i.credits !== null)
    const actual = today.reduce((sum, i) => sum + i.primaryPct, 0)
    if (actual < MIN_DAY_PCT) continue
    const scale = estimate(trailingWindow(increments, day, windowDays))
    if (scale === null) continue
    const predicted = scale * today.reduce((sum, i) => sum + i.credits!, 0)
    actualPct += actual
    predictedPct += predicted
    absError += Math.abs(predicted - actual)
    if (predicted < actual) underPredictedDays++
    days++
    running += predicted - actual
    worstRunningPts = Math.min(worstRunningPts, running)
  }
  return {
    days,
    actualPct,
    predictedPct,
    wapePct: actualPct > 0 ? absError / actualPct * 100 : 0,
    signedErrorPct: actualPct > 0 ? (predictedPct - actualPct) / actualPct * 100 : 0,
    underPredictedDays,
    underPredictedShare: days > 0 ? underPredictedDays / days : 0,
    worstRunningPts,
  }
}

export interface Health {
  readonly healthy: boolean
  /** Empty when healthy; otherwise each failed threshold. */
  readonly reasons: readonly string[]
}

/**
 * Unhealthy (or unscored) means admission falls back to halting on the first limit error with a
 * flat margin: it fails closed.
 */
export function assessHealth(result: PrequentialResult, thresholds: Policy['quota']['health']): Health {
  const reasons: string[] = []
  if (result.days === 0) reasons.push('no scorable days yet')
  if (result.wapePct > thresholds.maxWapePct) reasons.push(`WAPE ${result.wapePct.toFixed(0)}% > ${thresholds.maxWapePct}%`)
  if (Math.abs(result.signedErrorPct) > thresholds.maxAbsSignedErrorPct) {
    reasons.push(`signed error ${result.signedErrorPct.toFixed(0)}% outside ±${thresholds.maxAbsSignedErrorPct}%`)
  }
  if (result.underPredictedShare > thresholds.maxUnderPredictedShare) {
    reasons.push(`under-predicted on ${result.underPredictedDays}/${result.days} days (> ${(thresholds.maxUnderPredictedShare * 100).toFixed(0)}%)`)
  }
  return { healthy: reasons.length === 0, reasons }
}

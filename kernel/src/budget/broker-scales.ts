import type { DatabaseSync } from 'node:sqlite'
import { type Increment, credits, dailyScales } from '@daemon/budget'
import type { ModelPrice } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import { recordQuotaScales } from '../quota.ts'
import { localDay } from './meter.ts'

/**
 * The quota scale from the broker's own traffic, for a brain with no Codex CLI
 * logs (the VPS). Each metered response carries the provider's reading of the 5-hour window; the step
 * from one reading to the next, paid by the request between them, is an increment like the ones the
 * Codex-log learner pairs. The owner's own Codex CLI use in the same window is invisible here, so the
 * scale errs high and admission errs toward refusing. A day with a scale from Codex logs keeps it.
 */

const MAX_GAP_MS = 30 * 60_000
const PRIMARY_WINDOW_MINUTES = 300
const KEEP_DAYS = 35

export interface Reading {
  readonly requestId: string
  readonly model: string
  readonly input: number
  readonly cached: number
  readonly output: number
  readonly limits: { readonly primaryPct: number, readonly windowMinutes: number, readonly resetAt: number }
}

export function recordReading(db: DatabaseSync, reading: Reading, at: Date): void {
  db.prepare('INSERT OR IGNORE INTO quota_readings (request_id, at, model, primary_pct, window_minutes, reset_at, input, cached, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(reading.requestId, at.toISOString(), reading.model, reading.limits.primaryPct, reading.limits.windowMinutes, reading.limits.resetAt, reading.input, reading.cached, reading.output)
}

/** Increments from consecutive readings of one 5-hour window, at most 30 minutes apart, never going down. */
export function readingIncrements(rows: ReadonlyArray<{ at: string, model: string, pct: number, window: number, reset: number, input: number, cached: number, output: number }>, prices: Readonly<Record<string, ModelPrice>>): Increment[] {
  const out: Increment[] = []
  const sorted = rows.filter(r => r.window === PRIMARY_WINDOW_MINUTES).toSorted((a, b) => a.at.localeCompare(b.at))
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!
    const b = sorted[i]!
    const gap = Date.parse(b.at) - Date.parse(a.at)
    if (gap > MAX_GAP_MS || Math.abs(b.reset - a.reset) * 1000 > MAX_GAP_MS || b.pct < a.pct) continue
    const price = prices[b.model]
    out.push({
      at: Date.parse(b.at), day: b.at.slice(0, 10), model: b.model, primaryPct: b.pct - a.pct, inputMillions: b.input / 1e6,
      credits: price ? credits({ input: b.input, cached: b.cached, output: b.output }, price) : null,
    })
  }
  return out
}

export class BrokerScales {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly prices: () => Readonly<Record<string, ModelPrice>>
  private learnedDay: string | null = null

  constructor(deps: { db: DatabaseSync, ledger: Ledger, prices: () => Readonly<Record<string, ModelPrice>> }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.prices = deps.prices
  }

  /** Once at boot and once per local day. */
  tick(now: Date): void {
    const day = localDay(now)
    if (this.learnedDay === day) return
    this.learnedDay = day
    this.learn(now)
  }

  learn(now: Date): number {
    this.db.prepare('DELETE FROM quota_readings WHERE at < ?').run(new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString())
    const rows = this.db.prepare('SELECT at, model, primary_pct AS pct, window_minutes AS window, reset_at AS reset, input, cached, output FROM quota_readings').all()
      .map(r => ({ at: String(r.at), model: String(r.model), pct: Number(r.pct), window: Number(r.window), reset: Number(r.reset), input: Number(r.input), cached: Number(r.cached), output: Number(r.output) }))
    const fromLogs = new Set(this.db.prepare("SELECT DISTINCT day FROM quota_scale WHERE source = 'codex-log'").all().map(r => String(r.day)))
    const scales = dailyScales(readingIncrements(rows, this.prices())).filter(s => !fromLogs.has(s.day))
    if (scales.length === 0) return 0
    return recordQuotaScales(this.db, this.ledger, scales, now, 'broker')
  }
}

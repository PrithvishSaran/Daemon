import type { DatabaseSync } from 'node:sqlite'
import type { QuotaScaleSchema } from '@daemon/contract'
import type { z } from 'zod'
import { transaction } from './db/open-writer.ts'
import type { Ledger } from './ledger.ts'

export type QuotaScale = z.output<typeof QuotaScaleSchema>

/** Stores learned daily scales; recomputing a day replaces it. */
export function recordQuotaScales(db: DatabaseSync, ledger: Ledger, scales: readonly QuotaScale[], now: Date, source: 'codex-log' | 'broker' = 'codex-log'): number {
  return transaction(db, () => {
    const upsert = db.prepare(`
      INSERT INTO quota_scale (day, model, scale, credits, primary_pct, computed_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (day, model) DO UPDATE SET
        scale = excluded.scale, credits = excluded.credits,
        primary_pct = excluded.primary_pct, computed_at = excluded.computed_at, source = excluded.source
    `)
    for (const s of scales) upsert.run(s.day, s.model ?? '*', s.scale, s.credits, s.primaryPct, now.toISOString(), source)
    ledger.append({ kind: 'quota.scales', actor: 'budget', data: { stored: scales.length, source } })
    return scales.length
  })
}

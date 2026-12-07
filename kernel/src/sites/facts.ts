import type { DatabaseSync } from 'node:sqlite'
import { uuidv7 } from '../ids.ts'

/**
 * The field-notes store: one active row per site, kind and key. A retired row is kept,
 * so the history of what was believed and when is never lost (archive, never delete).
 */

export type FactKind = 'os' | 'shell' | 'tool' | 'layout' | 'command' | 'limit'
export type FactSource = 'probe' | 'declared' | 'observed' | 'verified'

export interface Fact {
  readonly factId: string
  readonly siteId: string
  readonly kind: FactKind
  readonly key: string
  readonly value: Record<string, unknown>
  readonly source: FactSource
  readonly seen: number
  readonly observedAt: string
  readonly verifiedAt: string | null
  readonly expiresAt: string | null
}

export class Facts {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db
    this.now = now
  }

  live(siteId: string, kind?: FactKind): Fact[] {
    const rows = kind === undefined
      ? this.db.prepare("SELECT * FROM site_facts WHERE site_id = ? AND status = 'active' ORDER BY kind, key").all(siteId)
      : this.db.prepare("SELECT * FROM site_facts WHERE site_id = ? AND kind = ? AND status = 'active' ORDER BY key").all(siteId, kind)
    return rows.map(toFact)
  }

  get(siteId: string, kind: FactKind, key: string): Fact | null {
    const row = this.db.prepare("SELECT * FROM site_facts WHERE site_id = ? AND kind = ? AND key = ? AND status = 'active'").get(siteId, kind, key)
    return row === undefined ? null : toFact(row)
  }

  /**
   * Stores what was measured. The same value from the same source refreshes the row (seen + 1, new
   * expiry); a different value or source retires the old row and starts a new one.
   */
  put(siteId: string, kind: FactKind, key: string, value: Record<string, unknown>, source: FactSource, expiresAt: string | null): string {
    const at = this.now().toISOString()
    const current = this.get(siteId, kind, key)
    const json = JSON.stringify(value)
    if (current !== null && current.source === source && JSON.stringify(current.value) === json) {
      this.db.prepare('UPDATE site_facts SET seen = seen + 1, observed_at = ?, expires_at = ?, verified_at = CASE WHEN source = \'verified\' THEN ? ELSE verified_at END WHERE fact_id = ?')
        .run(at, expiresAt, at, current.factId)
      return current.factId
    }
    if (current !== null) this.retire(current.factId)
    const factId = uuidv7(this.now().getTime())
    this.db.prepare(`INSERT INTO site_facts (fact_id, site_id, kind, key, value, source, status, seen, observed_at, verified_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
      .run(factId, siteId, kind, key, json, source, current === null ? 1 : current.seen + 1, at, source === 'verified' ? at : null, expiresAt)
    return factId
  }

  /** Counters of an unchanged belief (times, legs seen): updated in place, so they make no history. */
  refresh(factId: string, value: Record<string, unknown>, expiresAt: string | null): void {
    this.db.prepare("UPDATE site_facts SET value = ?, seen = seen + 1, observed_at = ?, expires_at = ? WHERE fact_id = ? AND status = 'active'")
      .run(JSON.stringify(value), this.now().toISOString(), expiresAt, factId)
  }

  retire(factId: string): void {
    this.db.prepare("UPDATE site_facts SET status = 'retired', retired_at = ? WHERE fact_id = ? AND status = 'active'").run(this.now().toISOString(), factId)
  }

  /** Retires every active fact past its expiry; returns how many. */
  expire(): number {
    return Number(this.db.prepare("UPDATE site_facts SET status = 'retired', retired_at = ? WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?")
      .run(this.now().toISOString(), this.now().toISOString()).changes)
  }
}

function toFact(row: Record<string, unknown>): Fact {
  return {
    factId: String(row.fact_id),
    siteId: String(row.site_id),
    kind: String(row.kind) as FactKind,
    key: String(row.key),
    value: JSON.parse(String(row.value)) as Record<string, unknown>,
    source: String(row.source) as FactSource,
    seen: Number(row.seen),
    observedAt: String(row.observed_at),
    verifiedAt: row.verified_at === null ? null : String(row.verified_at),
    expiresAt: row.expires_at === null ? null : String(row.expires_at),
  }
}

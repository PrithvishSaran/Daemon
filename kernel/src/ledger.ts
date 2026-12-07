import type { DatabaseSync } from 'node:sqlite'
import { LedgerAppendSchema } from '@daemon/contract'
import type { z } from 'zod'
import { uuidv7 } from './ids.ts'

export type LedgerAppend = z.input<typeof LedgerAppendSchema>

export interface LedgerEntry {
  readonly seq: number
  readonly id: string
  readonly at: string
  readonly kind: string
  readonly actor: string
  readonly subject: string | null
  readonly data: Record<string, unknown> | null
}

const MAX_DATA_BYTES = 16 * 1024

/** The append-only record of every decision. The schema refuses updates and deletes. */
export class Ledger {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db
    this.now = now
  }

  append(input: LedgerAppend): { id: string, seq: number, at: string } {
    const entry = LedgerAppendSchema.parse(input)
    const data = entry.data === undefined ? null : JSON.stringify(entry.data)
    if (data !== null && Buffer.byteLength(data) > MAX_DATA_BYTES) throw new Error('ledger data too large')
    const at = this.now()
    const id = uuidv7(at.getTime())
    const result = this.db.prepare('INSERT INTO ledger (id, at, kind, actor, subject, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, at.toISOString(), entry.kind, entry.actor, entry.subject ?? null, data)
    return { id, seq: Number(result.lastInsertRowid), at: at.toISOString() }
  }

  list(filter: { kind?: string, afterSeq?: number, limit?: number } = {}): LedgerEntry[] {
    const rows = this.db.prepare(`
      SELECT seq, id, at, kind, actor, subject, data FROM ledger
      WHERE (:kind IS NULL OR kind = :kind) AND seq > :afterSeq
      ORDER BY seq LIMIT :limit
    `).all({ kind: filter.kind ?? null, afterSeq: filter.afterSeq ?? 0, limit: filter.limit ?? 1000 })
    return rows.map(row => ({
      seq: Number(row.seq),
      id: String(row.id),
      at: String(row.at),
      kind: String(row.kind),
      actor: String(row.actor),
      subject: row.subject === null ? null : String(row.subject),
      data: row.data === null ? null : JSON.parse(String(row.data)) as Record<string, unknown>,
    }))
  }
}

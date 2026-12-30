import type { DatabaseSync } from 'node:sqlite'
import type { ConclusionBatch } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import { localDay } from '../budget/meter.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Memory } from './memory.ts'
import { type BatchMessage, validateBatch } from './validate.ts'

/**
 * Memory Level 1's kernel side: it hands the host the deriver's next batch and stores
 * what the subagent returns, after the validator. The model runs in the host; only this class
 * writes its results, and only for the owner.
 */

export interface DeriveBatch {
  readonly personId: string
  readonly messages: Array<{ id: string, role: 'person' | 'agent', at: string, text: string }>
  readonly facts: Array<{ id: string, kind: string, text: string }>
  /** The highest message rowid in the batch: `applyDerived` advances the cursor to it. */
  readonly upTo: number
  /** Messages captured past the cursor in all, including those beyond this batch. */
  readonly pending: number
  /** `maxBadBatches` bad batches in a row: Level 1 waits for the owner's `/memory on`. */
  readonly paused: boolean
}

export interface DeriveOutcome {
  readonly accepted: number
  readonly rejected: number
  readonly superseded: number
  readonly outcome: 'ok' | 'bad'
  /** True when this batch made `maxBadBatches` bad ones in a row: Level 1 pauses. */
  readonly paused: boolean
}

const FACTS_SHOWN = 80

export class MemoryLevel1 {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly memory: Memory
  private readonly policy: PolicyStore
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, memory: Memory, policy: PolicyStore, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.memory = deps.memory
    this.policy = deps.policy
    this.now = deps.now
  }

  /**
   * `/memory on|off` (on by default): a new Policy revision by the owner. Turning
   * it on also ends a pause after bad batches, so the next batch gets a fresh start.
   */
  setEnabled(personId: string, enabled: boolean): void {
    this.assertOwner(personId)
    const { policy } = this.policy.current()
    if (policy.memory.level1.enabled !== enabled) {
      this.policy.propose({ ...policy, memory: { ...policy.memory, level1: { ...policy.memory.level1, enabled } } }, `owner:${personId}`, `/memory ${enabled ? 'on' : 'off'}`)
    }
    if (enabled && this.badStreak(personId) > 0) this.recordRun(personId, 'derive', 'ok', 0, 0, 'resumed by the owner')
  }

  /** For `/memory`: which level runs, why not Level 1, and today's memory spend. */
  status(personId: string): { enabled: boolean, paused: boolean, lastRun: { kind: string, at: string, outcome: string, reason: string | null } | null, backlog: number, todayPct: number } {
    const level1 = this.policy.current().policy.memory.level1
    const last = this.db.prepare('SELECT kind, at, outcome, reason FROM memory_runs WHERE person_id = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(personId)
    const backlog = Number(this.db.prepare('SELECT COUNT(*) AS n FROM mem_messages WHERE person_id = ? AND rowid > ?').get(personId, this.cursor(personId))!.n)
    const today = Number(this.db.prepare("SELECT COALESCE(SUM(weekly_pct), 0) AS pct FROM spend WHERE day = ? AND role = 'memory'").get(localDay(this.now()))!.pct)
    return {
      enabled: level1.enabled,
      paused: this.badStreak(personId) >= level1.maxBadBatches,
      lastRun: last ? { kind: String(last.kind), at: String(last.at), outcome: String(last.outcome), reason: last.reason === null ? null : String(last.reason) } : null,
      backlog,
      todayPct: today,
    }
  }

  /** The next batch past the Person's deriver cursor, oldest first; empty when nothing is new. */
  deriveBatch(personId: string, max: number, maxBadBatches: number): DeriveBatch {
    this.assertOwner(personId)
    const cursor = this.cursor(personId)
    const messages = this.db.prepare(`
      SELECT rowid, id, role, at, text FROM mem_messages WHERE person_id = ? AND rowid > ? ORDER BY rowid LIMIT ?
    `).all(personId, cursor, max)
    const pending = Number(this.db.prepare('SELECT COUNT(*) AS n FROM mem_messages WHERE person_id = ? AND rowid > ?').get(personId, cursor)!.n)
    const facts = this.db.prepare(`
      SELECT id, kind, text FROM mem_facts WHERE person_id = ? AND status = 'active' ORDER BY kind = 'pinned' DESC, updated_at DESC LIMIT ${FACTS_SHOWN}
    `).all(personId)
    return {
      personId,
      messages: messages.map(m => ({ id: String(m.id), role: m.role as 'person' | 'agent', at: String(m.at), text: String(m.text) })),
      facts: facts.map(f => ({ id: String(f.id), kind: String(f.kind), text: String(f.text) })),
      upTo: messages.length === 0 ? cursor : Number(messages.at(-1)!.rowid),
      pending,
      paused: this.badStreak(personId) >= maxBadBatches,
    }
  }

  /**
   * Stores a validated deriver result and advances the cursor to `upTo`, in one transaction. The
   * batch it validates against is rebuilt here from the cursor, so evidence can cite only messages
   * the host was actually given. A repeat for an already-applied `upTo` stores nothing.
   */
  applyDerived(personId: string, upTo: number, batch: ConclusionBatch, maxBadBatches: number): DeriveOutcome {
    this.assertOwner(personId)
    return transaction(this.db, () => {
      const cursor = this.cursor(personId)
      if (upTo <= cursor) return { accepted: 0, rejected: 0, superseded: 0, outcome: 'ok', paused: false }
      const rows = this.db.prepare('SELECT id, person_id, role, text FROM mem_messages WHERE person_id = ? AND rowid > ? AND rowid <= ?').all(personId, cursor, upTo)
      const messages = new Map<string, BatchMessage>(rows.map(r => [String(r.id), { personId: String(r.person_id), role: r.role as 'person' | 'agent', text: String(r.text) }]))
      const activeFacts = new Map(this.db.prepare("SELECT id, person_id FROM mem_facts WHERE person_id = ? AND status = 'active'").all(personId)
        .map(r => [String(r.id), { personId: String(r.person_id) }]))
      const result = validateBatch(batch, { personId, messages, activeFacts })

      // "Most of a batch" rejected: the whole batch is dropped and counts toward a pause.
      const proposed = batch.conclusions.length
      const outcome = proposed > 0 && (proposed - result.accepted.length) * 2 > proposed ? 'bad' : 'ok'
      const stored = new Map<number, string>()
      const rejected = [...result.rejected]
      let superseded = 0
      if (outcome === 'ok') {
        for (const c of result.accepted) {
          const id = this.memory.addFact(personId, c.kind, c.text, c.evidence, 'deriver', c.premises, { keywords: c.keywords, confidence: c.confidence })
          if (id) stored.set(c.index, id)
          else rejected.push({ item: `conclusion ${c.index}`, reason: 'refused by the trust filter or a /forget' })
        }
        for (const s of result.supersedes) {
          const by = stored.get(s.byIndex)
          if (!by || by === s.factId) continue
          superseded += Number(this.db.prepare(`
            UPDATE mem_facts SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active'
          `).run(by, this.now().toISOString(), s.factId).changes)
        }
        // The owner-only capture stream has consecutive rowids until a forget.
        // A summary has no per-quote evidence to validate across a deleted gap.
        if (result.episodeSummary && messages.size === upTo - cursor) {
          this.db.prepare(`
            INSERT INTO mem_episodes (id, session_id, person_ids, summary, from_seq, to_seq, at, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'deriver')
          `).run(`e_${uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)}`, `deriver:${personId}`, JSON.stringify([personId]), result.episodeSummary, cursor + 1, upTo, this.now().toISOString())
        }
      }
      // A dropped batch still moves the cursor: its messages stay captured for Level 0 recall.
      this.setCursor(personId, upTo)

      for (const r of rejected) this.ledger.append({ kind: 'memory.rejected', actor: 'memory', subject: personId, data: r })
      this.recordRun(personId, 'derive', outcome, stored.size, rejected.length, null)
      const paused = outcome === 'bad' && this.badStreak(personId) >= maxBadBatches
      this.ledger.append({ kind: 'memory.derived', actor: 'memory', subject: personId, data: { accepted: stored.size, rejected: rejected.length, superseded, outcome, paused } })
      return { accepted: stored.size, rejected: rejected.length, superseded, outcome, paused }
    })
  }

  /** A run where Level 1 did not happen and Level 0 stood in. */
  recordFallback(personId: string, kind: 'derive' | 'dream' | 'ask', reason: string): void {
    this.recordRun(personId, kind, 'fallback', 0, 0, reason.slice(0, 300))
  }

  /** Deriver batches in a row, newest first, that the validator mostly rejected. */
  badStreak(personId: string): number {
    let streak = 0
    for (const r of this.db.prepare("SELECT outcome FROM memory_runs WHERE person_id = ? AND kind = 'derive' AND outcome != 'fallback' ORDER BY at DESC, rowid DESC LIMIT 20").all(personId)) {
      if (r.outcome !== 'bad') break
      streak++
    }
    return streak
  }

  /** One row of `memory_runs`. */
  recordRun(personId: string, kind: 'derive' | 'dream' | 'ask', outcome: 'ok' | 'bad' | 'fallback', accepted: number, rejected: number, reason: string | null): void {
    this.db.prepare(`
      INSERT INTO memory_runs (run_id, person_id, kind, at, outcome, accepted, rejected, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uuidv7(this.now().getTime()), personId, kind, this.now().toISOString(), outcome, accepted, rejected, reason)
  }

  private cursor(personId: string): number {
    return Number(this.db.prepare('SELECT sent FROM capture_cursors WHERE session_id = ?').get(`deriver:${personId}`)?.sent ?? 0)
  }

  private setCursor(personId: string, upTo: number): void {
    this.db.prepare(`
      INSERT INTO capture_cursors (session_id, sent, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET sent = excluded.sent, updated_at = excluded.updated_at
    `).run(`deriver:${personId}`, upTo, this.now().toISOString())
  }

  assertOwner(personId: string): void {
    const row = this.db.prepare('SELECT class FROM persons WHERE person_id = ?').get(personId)
    if (row?.class !== 'owner') throw new Error('memory Level 1 keeps the owner only')
  }
}

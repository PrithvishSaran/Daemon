import type { DatabaseSync } from 'node:sqlite'
import { CARD_LINES_MAX, CONCLUSION_TEXT_MAX, type DreamBatch, INDUCTIVE_MIN_PREMISES, instructionScan } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import type { Ledger } from '../ledger.ts'
import type { MemoryLevel1 } from './level1.ts'
import type { CardLine, Memory } from './memory.ts'

/**
 * The dream's kernel side: the facts it reads, and the validated result. It may
 * retire a fact in favour of another, add inductive facts on at least three active ones, and
 * rewrite the card's learned lines. Pinned facts are the owner's own words: the dream neither
 * retires nor rewrites them. The replaced card is kept in `mem_card_history` for rollback.
 */

export interface DreamInput {
  readonly personId: string
  /** False when no fact changed since the last dream: there is nothing to consolidate. */
  readonly due: boolean
  readonly facts: Array<{ id: string, kind: string, text: string, at: string }>
  readonly card: Array<{ text: string, factIds: string[] }>
  /** Learned lines the card has room for, after every pinned fact. */
  readonly cardRoom: number
}

export interface DreamOutcome {
  readonly superseded: number
  readonly inductive: number
  readonly cardLines: number
  readonly rejected: number
  readonly outcome: 'ok' | 'bad'
}

const FACTS_SHOWN = 200

export class Dream {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly memory: Memory
  private readonly level1: MemoryLevel1
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, memory: Memory, level1: MemoryLevel1, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.memory = deps.memory
    this.level1 = deps.level1
    this.now = deps.now
  }

  input(personId: string): DreamInput {
    this.level1.assertOwner(personId)
    const last = this.db.prepare("SELECT MAX(at) AS at FROM memory_runs WHERE person_id = ? AND kind = 'dream' AND outcome != 'fallback'").get(personId)?.at
    const changed = this.db.prepare("SELECT 1 FROM mem_facts WHERE person_id = ? AND kind != 'pinned' AND updated_at > ? LIMIT 1").get(personId, last ?? '')
    const facts = this.db.prepare(`
      SELECT id, kind, text, updated_at FROM mem_facts WHERE person_id = ? AND status = 'active' ORDER BY kind = 'pinned' DESC, updated_at DESC LIMIT ${FACTS_SHOWN}
    `).all(personId)
    const card = this.memory.card(personId)
    return {
      personId,
      due: changed !== undefined,
      facts: facts.map(f => ({ id: String(f.id), kind: String(f.kind), text: String(f.text), at: String(f.updated_at) })),
      card: card.filter(l => l.kind !== 'pinned').map(l => ({ text: l.text, factIds: [...(l.factIds ?? [l.factId])] })),
      cardRoom: Math.max(0, CARD_LINES_MAX - card.filter(l => l.kind === 'pinned').length),
    }
  }

  apply(personId: string, batch: DreamBatch): DreamOutcome {
    this.level1.assertOwner(personId)
    return transaction(this.db, () => {
      const facts = new Map(this.db.prepare("SELECT id, kind FROM mem_facts WHERE person_id = ? AND status = 'active'").all(personId).map(r => [String(r.id), String(r.kind)]))
      const rejected: Array<{ item: string, reason: string }> = []
      const reject = (item: string, reason: string) => rejected.push({ item, reason })

      const retire: Array<{ factId: string, byFactId: string }> = []
      for (const s of batch.supersedes) {
        if (!facts.has(s.factId) || !facts.has(s.byFactId)) reject(`supersede ${s.factId}`, 'names a fact that is not active')
        else if (s.factId === s.byFactId) reject(`supersede ${s.factId}`, 'replaces a fact with itself')
        else if (facts.get(s.factId) === 'pinned') reject(`supersede ${s.factId}`, 'pinned facts are the owner\'s; only the owner changes them')
        else if (retire.some(r => r.factId === s.byFactId || r.factId === s.factId)) reject(`supersede ${s.factId}`, 'conflicts with another supersede in this batch')
        else retire.push({ factId: s.factId, byFactId: s.byFactId })
      }
      const stillActive = (id: string) => facts.has(id) && !retire.some(r => r.factId === id)

      const inductive = batch.inductive.filter((f, i) => {
        const premises = new Set(f.premises)
        const reason = textProblem(f.text) ?? (f.confidence === 'low' ? 'low confidence' : null)
          ?? (premises.size < INDUCTIVE_MIN_PREMISES ? `fewer than ${INDUCTIVE_MIN_PREMISES} premises` : null)
          ?? ([...premises].some(p => !stillActive(p)) ? 'a premise is not an active fact' : null)
        if (reason) reject(`inductive ${i}`, reason)
        return reason === null
      })

      const input = this.input(personId)
      const card = batch.card.filter((line, i) => {
        const reason = i >= input.cardRoom ? 'the card is full' : textProblem(line.text)
          ?? (line.factIds.length === 0 ? 'cites no fact' : null)
          ?? (line.factIds.some(id => !stillActive(id)) ? 'cites a fact that is not active' : null)
        if (reason) reject(`card line ${i}`, reason)
        return reason === null
      })

      const proposed = batch.supersedes.length + batch.inductive.length + batch.card.length
      const outcome = proposed > 0 && rejected.length * 2 > proposed ? 'bad' : 'ok'
      let added = 0
      if (outcome === 'ok') {
        const at = this.now().toISOString()
        for (const r of retire) {
          this.db.prepare("UPDATE mem_facts SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active'").run(r.byFactId, at, r.factId)
        }
        for (const f of inductive) {
          if (this.memory.addFact(personId, 'inductive', f.text.trim(), [], 'dream', [...new Set(f.premises)], { keywords: f.keywords.map(k => k.trim().toLowerCase()).filter(Boolean).slice(0, 8), confidence: f.confidence })) added++
        }
        this.keepCurrentCard(personId)
        const learned: CardLine[] = card.map(l => ({ factId: l.factIds[0]!, factIds: [...new Set(l.factIds)], kind: 'learned', text: l.text.trim(), at }))
        // An empty card from the dream keeps the learned lines the card already has.
        this.memory.rebuildCard(personId, learned.length > 0 ? learned : undefined)
      }
      for (const r of rejected) this.ledger.append({ kind: 'memory.rejected', actor: 'memory', subject: personId, data: { ...r, run: 'dream' } })
      const result = { superseded: outcome === 'ok' ? retire.length : 0, inductive: added, cardLines: outcome === 'ok' ? card.length : 0, rejected: rejected.length, outcome } as const
      this.level1.recordRun(personId, 'dream', outcome, result.superseded + added + result.cardLines, rejected.length, null)
      this.ledger.append({ kind: 'memory.dreamed', actor: 'memory', subject: personId, data: { ...result } })
      return result
    })
  }

  /** The card the dream replaces, for rollback. */
  private keepCurrentCard(personId: string): void {
    this.db.prepare(`
      INSERT INTO mem_card_history (person_id, revision, lines, source, replaced_at)
      SELECT person_id, revision, lines, source, ? FROM mem_cards WHERE person_id = ?
      ON CONFLICT DO NOTHING
    `).run(this.now().toISOString(), personId)
  }
}

function textProblem(text: string): string | null {
  const t = text.trim()
  if (t === '' || t.length > CONCLUSION_TEXT_MAX) return `text must be 1–${CONCLUSION_TEXT_MAX} characters`
  const scan = instructionScan(t)
  return scan ? `instruction scan: ${scan}` : null
}

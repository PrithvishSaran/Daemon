import type { DatabaseSync } from 'node:sqlite'
import { instructionScan } from '@daemon/contract'

/**
 * Level 0 recall, over the host's read-only `os.db` handle. Lexical only: FTS5 with
 * BM25, plus recency, kind and use weights; no model call. Then the trust filter: only
 * owner or trusted Persons, nothing suppressed by /forget, nothing that reads as an instruction.
 */

export interface RecallItem {
  readonly id: string
  readonly kind: 'pinned' | 'stated' | 'explicit' | 'deductive' | 'inductive' | 'episode' | 'message'
  readonly text: string
  readonly at: string
  readonly role?: 'person' | 'agent'
  readonly score: number
}

export interface RecallResult {
  readonly items: RecallItem[]
  /** Items the trust filter removed, by reason: the caller records them in the ledger. */
  readonly dropped: Array<{ id: string, reason: string }>
}

const KIND_WEIGHT: Record<RecallItem['kind'], number> = { pinned: 1, stated: 0.8, explicit: 0.8, deductive: 0.6, inductive: 0.5, episode: 0.4, message: 0.3 }
const GROUP_ORDER: Record<RecallItem['kind'], number> = { pinned: 0, stated: 1, explicit: 1, deductive: 1, inductive: 1, episode: 2, message: 3 }
const HALF_LIFE_DAYS = 30
const MAX_TERMS = 8
const PER_TABLE = 40
const STOP_WORDS = new Set(('a an and are as at be but by can could did do does for from had has have he her his how i if in into is it its '
  + 'me my no not of on or our she so that the their them then there they this to was we were what when where which who why will with '
  + 'would you your about again any just like know tell remember said say').split(' '))

function tokenise(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !STOP_WORDS.has(w)))]
}

/** Rank by rarity across all three sources, including summary-only hits.
 * Bound synchronous SQLite work on pasted text and keep both ends of the question. */
export function queryTerms(db: DatabaseSync, query: string, personIds: readonly string[]): string[] {
  return rankTerms(db, tokenise(query), personIds)
}

function rankTerms(db: DatabaseSync, words: string[], personIds: readonly string[]): string[] {
  const candidates = words.length > 64 ? [...words.slice(0, 32), ...words.slice(-32)] : words
  const count = db.prepare(`
    WITH people AS (SELECT value AS id FROM json_each(:ids))
    SELECT
      (SELECT COUNT(*) FROM mem_messages_fts JOIN mem_messages m ON m.rowid = mem_messages_fts.rowid
        WHERE mem_messages_fts MATCH :term AND m.person_id IN (SELECT id FROM people)) +
      (SELECT COUNT(*) FROM mem_facts_fts JOIN mem_facts f ON f.rowid = mem_facts_fts.rowid
        WHERE mem_facts_fts MATCH :term AND f.status = 'active' AND f.person_id IN (SELECT id FROM people)) +
      (SELECT COUNT(*) FROM mem_episodes_fts JOIN mem_episodes e ON e.rowid = mem_episodes_fts.rowid
        WHERE mem_episodes_fts MATCH :term AND EXISTS (SELECT 1 FROM json_each(e.person_ids) WHERE value IN (SELECT id FROM people))) AS n
  `)
  const ids = JSON.stringify(personIds)
  return candidates
    .map(term => ({ term, df: Number(count.get({ ids, term: `"${term}"` })!.n) }))
    .filter(t => t.df > 0)
    .sort((a, b) => a.df - b.df)
    .slice(0, MAX_TERMS)
    .map(t => t.term)
}

export function recall(db: DatabaseSync, input: { personIds: readonly string[], query: string, now: Date, maxChars: number }): RecallResult {
  const { personIds, now } = input
  const trusted = db.prepare(`SELECT person_id FROM persons WHERE class IN ('owner', 'trusted') AND person_id IN (${placeholders(personIds)})`)
    .all(...personIds).map(r => String(r.person_id))
  if (trusted.length === 0) return { items: [], dropped: [] }
  const words = tokenise(input.query)
  const terms = words.length <= MAX_TERMS ? words : rankTerms(db, words, trusted)
  if (terms.length === 0) return { items: [], dropped: [] }
  const match = terms.map(t => `"${t}"`).join(' OR ')
  const persons = placeholders(trusted)

  const raw: Row[] = [
    ...(db.prepare(`
      SELECT f.id, f.kind, f.text, f.updated_at AS at, f.uses, bm25(mem_facts_fts) AS bm FROM mem_facts_fts JOIN mem_facts f ON f.rowid = mem_facts_fts.rowid
      WHERE mem_facts_fts MATCH ? AND f.status = 'active' AND f.person_id IN (${persons}) ORDER BY bm LIMIT ${PER_TABLE}
    `).all(match, ...trusted) as unknown as Row[]),
    ...(db.prepare(`
      SELECT e.id, 'episode' AS kind, e.summary AS text, e.at, 0 AS uses, bm25(mem_episodes_fts) AS bm FROM mem_episodes_fts JOIN mem_episodes e ON e.rowid = mem_episodes_fts.rowid
      WHERE mem_episodes_fts MATCH ? AND EXISTS (SELECT 1 FROM json_each(e.person_ids) WHERE value IN (${persons})) ORDER BY bm LIMIT ${PER_TABLE}
    `).all(match, ...trusted) as unknown as Row[]),
    ...(db.prepare(`
      SELECT m.id, 'message' AS kind, m.text, m.at, 0 AS uses, m.role, bm25(mem_messages_fts) AS bm FROM mem_messages_fts JOIN mem_messages m ON m.rowid = mem_messages_fts.rowid
      WHERE mem_messages_fts MATCH ? AND m.person_id IN (${persons}) ORDER BY bm LIMIT ${PER_TABLE}
    `).all(match, ...trusted) as unknown as Row[]),
  ]
  const best = Math.max(...raw.map(r => -Number(r.bm)), Number.EPSILON)
  // One /forget's words, space-joined: a text with all of them, in any order, stays forgotten.
  const suppressed = db.prepare(`SELECT term FROM suppressions WHERE person_id IN (${persons})`).all(...trusted).map(r => String(r.term).split(' '))

  const dropped: RecallResult['dropped'] = []
  const scored: RecallItem[] = []
  for (const r of raw) {
    const id = String(r.id)
    const text = String(r.text)
    const lower = text.toLowerCase()
    if (suppressed.some(words => words.every(word => lower.includes(word)))) continue
    const scan = instructionScan(text)
    if (scan) {
      dropped.push({ id, reason: scan })
      continue
    }
    const kind = String(r.kind) as RecallItem['kind']
    const ageDays = Math.max(0, (now.getTime() - Date.parse(String(r.at))) / 86_400_000)
    const score = 0.6 * (-Number(r.bm) / best) + 0.25 * 0.5 ** (ageDays / HALF_LIFE_DAYS) + KIND_WEIGHT[kind] + 0.05 * Math.log1p(Number(r.uses))
    scored.push({ id, kind, text, at: String(r.at), score, ...(r.role ? { role: r.role as 'person' | 'agent' } : {}) })
  }

  // Assemble by priority, whole items only: pinned → facts → episodes → messages.
  scored.sort((a, b) => GROUP_ORDER[a.kind] - GROUP_ORDER[b.kind] || b.score - a.score)
  const items: RecallItem[] = []
  const seen = new Set<string>()
  let chars = 0
  for (const item of scored) {
    const cost = item.text.length + 40
    if (chars + cost > input.maxChars) continue
    // Keep the highest-priority copy, while preserving who said a quote.
    const key = (item.role === 'agent' ? 'agent:' : 'owner:') + item.text.trim().replace(/\s+/g, ' ')
    if (seen.has(key)) continue
    seen.add(key)
    chars += cost
    items.push(item)
  }
  return { items, dropped }
}

interface Row { id: string, kind: string, text: string, at: string, uses: number, bm: number, role?: string }

function placeholders(values: readonly unknown[]): string {
  return values.length === 0 ? 'NULL' : values.map(() => '?').join(', ')
}

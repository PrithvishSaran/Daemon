import type { DatabaseSync } from 'node:sqlite'
import { uuidv7 } from '../ids.ts'

/**
 * Evolve's archive: every variant of a prompt or skill with its parent, never a single
 * hill-climbed line (Darwin Gödel Machine). Parents are chosen by clade productivity with Thompson
 * sampling (Huxley-Gödel): a variant whose descendants improved on their parents gets picked more,
 * but every clade keeps a chance. The Pareto front across task subsets is what survives when no
 * variant is best everywhere.
 */

export type Scores = Readonly<Record<string, number>>

export interface Variant {
  readonly id: string
  readonly parentId: string | null
  readonly scores: Scores | null
  /** Archive status; a `retired` variant (rolled back) keeps its lineage but is never a parent again. */
  readonly status?: string
}

/** Variants no other evaluated variant beats on every subset (and strictly on one). */
export function paretoFront(variants: readonly Variant[]): string[] {
  const scored = variants.filter((v): v is Variant & { scores: Scores } => v.scores !== null)
  const subsets = [...new Set(scored.flatMap(v => Object.keys(v.scores)))]
  const at = (v: { scores: Scores }, s: string) => v.scores[s] ?? 0
  const dominates = (a: { scores: Scores }, b: { scores: Scores }) => subsets.every(s => at(a, s) >= at(b, s)) && subsets.some(s => at(a, s) > at(b, s))
  return scored.filter(v => !scored.some(o => o !== v && dominates(o, v))).map(v => v.id)
}

/** Per evaluated variant: how many of its clade's members improved on their own parent, and how many did not. */
export function cladeStats(variants: readonly Variant[]): Map<string, { successes: number, failures: number }> {
  const byId = new Map(variants.map(v => [v.id, v]))
  const mean = (v: Variant) => (v.scores === null ? null : Object.values(v.scores).reduce((a, b) => a + b, 0) / Math.max(1, Object.keys(v.scores).length))
  const stats = new Map<string, { successes: number, failures: number }>()
  for (const v of variants) if (v.scores !== null) stats.set(v.id, { successes: 0, failures: 0 })
  for (const child of variants) {
    const parent = child.parentId === null ? undefined : byId.get(child.parentId)
    const c = mean(child)
    const p = parent ? mean(parent) : null
    if (c === null || p === null) continue
    // Credit every ancestor's clade.
    for (let a: Variant | undefined = parent; a; a = a.parentId === null ? undefined : byId.get(a.parentId)) {
      const s = stats.get(a.id)
      if (s) (c > p ? s.successes++ : s.failures++)
    }
  }
  return stats
}

/** A draw from Beta(a, b) for whole a, b ≥ 1: the a-th smallest of a + b − 1 uniforms. */
export function sampleBeta(a: number, b: number, rng: () => number): number {
  const draws = Array.from({ length: a + b - 1 }, rng).sort((x, y) => x - y)
  return draws[a - 1]!
}

export function selectParent(variants: readonly Variant[], rng: () => number = Math.random): string | null {
  let best: { id: string, draw: number } | null = null
  const retired = new Set(variants.filter(v => v.status === 'retired').map(v => v.id))
  for (const [id, s] of cladeStats(variants)) {
    if (retired.has(id)) continue
    const draw = sampleBeta(s.successes + 1, s.failures + 1, rng)
    if (best === null || draw > best.draw) best = { id, draw }
  }
  return best?.id ?? null
}

export class Archive {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db
    this.now = now
  }

  add(input: { target: 'prompt' | 'skill', name: string, parentId: string | null, body: string }): string {
    const id = uuidv7(this.now().getTime())
    this.db.prepare("INSERT INTO evolve_archive (variant_id, target, name, parent_id, body, status, created_at) VALUES (?, ?, ?, ?, ?, 'candidate', ?)")
      .run(id, input.target, input.name, input.parentId, input.body, this.now().toISOString())
    return id
  }

  score(variantId: string, scores: Scores): void {
    this.db.prepare("UPDATE evolve_archive SET scores = ?, status = 'evaluated' WHERE variant_id = ?").run(JSON.stringify(scores), variantId)
  }

  variants(target: 'prompt' | 'skill', name: string): Variant[] {
    return this.db.prepare("SELECT variant_id, parent_id, scores, status FROM evolve_archive WHERE target = ? AND name = ? AND status != 'rejected' ORDER BY rowid").all(target, name)
      .map(r => ({ id: String(r.variant_id), parentId: r.parent_id === null ? null : String(r.parent_id), scores: r.scores === null ? null : JSON.parse(String(r.scores)) as Scores, status: String(r.status) }))
  }
}

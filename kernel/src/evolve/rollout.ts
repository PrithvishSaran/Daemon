import type { DatabaseSync } from 'node:sqlite'
import type { EvolvePolicy } from '@daemon/contract'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'

/**
 * Staged rollout: a promoted variant runs in shadow (scored, serving nobody), then
 * for a share of new sessions, then for all, spending at least `minDaysPerStage` at each stage. A
 * live score more than `rollbackDrop` below the baseline at any stage rolls it back at once.
 */

export interface RolloutState {
  readonly stage: 'shadow' | 'share' | 'all' | 'rolled-back'
  readonly share: number
  readonly baseline: number
  readonly stageAt: string
}

export type RolloutStep = { readonly event: 'hold' | 'advance' | 'rollback' | 'done', readonly state: RolloutState, readonly reason: string }

export function stepRollout(state: RolloutState, score: number, now: Date, policy: Pick<EvolvePolicy, 'rolloutShares' | 'minDaysPerStage' | 'rollbackDrop'>): RolloutStep {
  if (state.stage === 'rolled-back' || state.stage === 'all') return { event: 'done', state, reason: `already ${state.stage}` }
  if (score < state.baseline - policy.rollbackDrop) {
    return { event: 'rollback', state: { ...state, stage: 'rolled-back', share: 0, stageAt: now.toISOString() }, reason: `score ${score.toFixed(2)} fell more than ${policy.rollbackDrop} below the baseline ${state.baseline.toFixed(2)}` }
  }
  if (now.getTime() - Date.parse(state.stageAt) < policy.minDaysPerStage * 86_400_000) return { event: 'hold', state, reason: 'too early to advance' }
  const next = state.stage === 'shadow' ? policy.rolloutShares[0]! : policy.rolloutShares.find(s => s > state.share)
  if (next === undefined || next >= 1) return { event: 'advance', state: { ...state, stage: 'all', share: 1, stageAt: now.toISOString() }, reason: 'served to all new sessions' }
  return { event: 'advance', state: { ...state, stage: 'share', share: next, stageAt: now.toISOString() }, reason: `served to ${Math.round(next * 100)}% of new sessions` }
}

export class Rollouts {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date
  /** What the variant now serves (the library's `variant.json`, or its admission at `all`). */
  private readonly onStep: (variantId: string, state: RolloutState) => void

  constructor(deps: { db: DatabaseSync, ledger: Ledger, now: () => Date, onStep?: (variantId: string, state: RolloutState) => void }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.now = deps.now
    this.onStep = deps.onStep ?? (() => {})
  }

  /** Rollouts still in shadow or at a share: the ones due observations. */
  live(): Array<{ rolloutId: string, variantId: string }> {
    return this.db.prepare("SELECT rollout_id, variant_id FROM evolve_rollouts WHERE stage IN ('shadow', 'share') ORDER BY started_at").all()
      .map(r => ({ rolloutId: String(r.rollout_id), variantId: String(r.variant_id) }))
  }

  start(variantId: string, baseline: number): string {
    const id = uuidv7(this.now().getTime())
    const at = this.now().toISOString()
    this.db.prepare("INSERT INTO evolve_rollouts (rollout_id, variant_id, stage, share, baseline, stage_at, started_at) VALUES (?, ?, 'shadow', 0, ?, ?, ?)").run(id, variantId, baseline, at, at)
    this.ledger.append({ kind: 'evolve.rollout', actor: 'evolve', subject: variantId, data: { rollout: id, stage: 'shadow', baseline } })
    return id
  }

  /** One observation of the live score; returns what happened. A rollback is ledgered as an alarm. */
  observe(rolloutId: string, score: number, policy: EvolvePolicy): RolloutStep {
    const row = this.db.prepare('SELECT variant_id, stage, share, baseline, stage_at FROM evolve_rollouts WHERE rollout_id = ?').get(rolloutId)
    if (!row) throw new Error(`no rollout ${rolloutId}`)
    const step = stepRollout({ stage: row.stage as RolloutState['stage'], share: Number(row.share), baseline: Number(row.baseline), stageAt: String(row.stage_at) }, score, this.now(), policy)
    if (step.event === 'advance' || step.event === 'rollback') {
      this.db.prepare('UPDATE evolve_rollouts SET stage = ?, share = ?, stage_at = ?, reason = ? WHERE rollout_id = ?').run(step.state.stage, step.state.share, step.state.stageAt, step.reason, rolloutId)
      if (step.event === 'rollback') this.db.prepare("UPDATE evolve_archive SET status = 'retired', reason = ? WHERE variant_id = ?").run(step.reason, String(row.variant_id))
      this.ledger.append({ kind: `evolve.${step.event}`, actor: 'evolve', subject: String(row.variant_id), data: { rollout: rolloutId, stage: step.state.stage, share: step.state.share, reason: step.reason } })
      this.onStep(String(row.variant_id), step.state)
    }
    return step
  }
}

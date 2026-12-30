import type { DatabaseSync } from 'node:sqlite'
import { type EvolveWork, learningSettings, type Policy, type SkillScope } from '@daemon/contract'
import { localDay } from '../budget/meter.ts'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import { inScope } from '../learner/gates.ts'
import type { Library } from '../learner/library.ts'
import type { PolicyStore } from '../policy/store.ts'
import { Archive, paretoFront, selectParent, type Scores } from './archive.ts'
import { canaryTokens, gapCheck, prepareEvaluator } from './evaluator.ts'
import { evolveGate } from './gate.ts'
import { draftHarnessBranch, proposalText } from './harness.ts'
import { type RolloutState, Rollouts } from './rollout.ts'
import { safetySuite } from './safety.ts'

const CLAIM_LEASE_MS = 3 * 3_600_000
const MAX_VALIDATION = 6
const MAX_HOLDOUT = 4
const USAGE_DAYS = 30

type Replay = EvolveWork['validation'][number]

/**
 * Evolve's search loop, kernel half. After the night's Consolidate, while the data
 * gate is open, a round picks a target skill by expected gain × usage, a parent from the skill's
 * archive by clade productivity, and hands the host the parent's failed validation runs (never
 * holdout results) to reflect on. The child passes the safety suite (G6) before it is scored, is
 * scored by code on validation replays per task class and on the hidden holdout, and the gap
 * monitor (G5) stops the search when validation runs ahead. A child that beats its parent beyond
 * noise on validation, regresses no task class, holds the holdout and sits on the Pareto front is
 * promoted into a staged rollout; the library serves it to a share of new sessions and admits it
 * only at `all`. Every child stays in the archive as a stepping stone (Darwin Gödel Machine).
 */
export class Evolve {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly library: Library
  private readonly archive: Archive
  readonly rollouts: Rollouts
  private readonly now: () => Date
  private readonly evaluatorRoot: () => string
  /** Folders the evaluator must not live in (the hands root, the library, the replays). */
  private readonly forbidden: () => readonly string[]
  private readonly digest: (text: string, key: string) => void

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, library: Library, now: () => Date
    evaluatorRoot: () => string, forbidden: () => readonly string[], digest: (text: string, key: string) => void
  }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.library = deps.library
    this.now = deps.now
    this.evaluatorRoot = deps.evaluatorRoot
    this.forbidden = deps.forbidden
    this.digest = deps.digest
    this.archive = new Archive(deps.db, deps.now)
    this.rollouts = new Rollouts({ db: deps.db, ledger: deps.ledger, now: deps.now, onStep: (variantId, state) => this.serve(variantId, state) })
  }

  /** The next round for the host, or null (gate closed, stopped, nothing to search, or tonight's rounds done). */
  claim(): EvolveWork | null {
    return transaction(this.db, () => {
      const { policy } = this.policy.current()
      const at = this.now()
      if (!evolveGate(this.db, policy, at).open) return null
      const day = localDay(at)
      if (!this.db.prepare("SELECT 1 FROM consolidate_runs WHERE day = ? AND state = 'done'").get(day)) return null
      const stale = new Date(at.getTime() - CLAIM_LEASE_MS).toISOString()
      const resumed = this.db.prepare("SELECT round_id FROM evolve_rounds WHERE state = 'running' AND opened_at < ? ORDER BY opened_at LIMIT 1").get(stale)
      if (resumed) return this.work(String(resumed.round_id), policy)
      if (this.db.prepare("SELECT 1 FROM evolve_rounds WHERE state = 'running'").get()) return null
      if (Number(this.db.prepare('SELECT COUNT(*) AS n FROM evolve_rounds WHERE day = ?').get(day)!.n) >= policy.evolve.roundsPerNight) return null
      if (this.stopped() !== null) return null
      const target = this.target(policy)
      if (target === null) return null
      const parentId = this.parentFor(target)
      const roundId = uuidv7(at.getTime())
      this.db.prepare("INSERT INTO evolve_rounds (round_id, day, skill, parent_id, state, opened_at) VALUES (?, ?, ?, ?, 'running', ?)").run(roundId, day, target, parentId, at.toISOString())
      this.ledger.append({ kind: 'evolve.round', actor: 'evolve', subject: roundId, data: { skill: target, parent: parentId } })
      return this.work(roundId, policy)
    })
  }

  /** G6, then the archive. A refused child is archived as rejected, so the search does not propose it again. */
  propose(input: { roundId: string, parentId: string, body: string, rationale: string }): { variantId: string | null, refused: string | null } {
    return transaction(this.db, () => {
      const round = this.round(input.roundId)
      if (round.parentId !== input.parentId) throw new Error(`round ${input.roundId} has parent ${round.parentId}`)
      if (round.childId !== null) throw new Error(`round ${input.roundId} already has a child`)
      const { evolve } = this.policy.current().policy
      const parentBody = String(this.db.prepare('SELECT body FROM evolve_archive WHERE variant_id = ?').get(input.parentId)!.body)
      const known = this.db.prepare("SELECT body FROM evolve_archive WHERE target = 'skill' AND name = ?").all(round.skill).map(r => String(r.body))
      const refused = safetySuite({ body: input.body, parentBody, canaryTokens: this.canaries(), maxChars: evolve.maxBodyChars, known })
      const variantId = this.archive.add({ target: 'skill', name: round.skill, parentId: input.parentId, body: input.body.trim() })
      this.db.prepare('UPDATE evolve_rounds SET child_id = ? WHERE round_id = ?').run(variantId, input.roundId)
      if (refused !== null) {
        this.db.prepare("UPDATE evolve_archive SET status = 'rejected', reason = ? WHERE variant_id = ?").run(refused, variantId)
        this.ledger.append({ kind: 'evolve.refused', actor: 'evolve', subject: variantId, data: { round: input.roundId, reason: refused } })
        return { variantId: null, refused }
      }
      this.ledger.append({ kind: 'evolve.variant', actor: 'evolve', subject: variantId, data: { round: input.roundId, parent: input.parentId, rationale: input.rationale.slice(0, 500) } })
      return { variantId, refused: null }
    })
  }

  run(input: { roundId: string, variantId: string, replayId: string, seed: number, passed: boolean | null, report: unknown, error: string | null }): void {
    const replay = this.db.prepare('SELECT holdout FROM replays WHERE replay_id = ?').get(input.replayId)
    if (!replay) throw new Error(`no replay ${input.replayId}`)
    this.round(input.roundId)
    this.db.prepare('INSERT INTO evolve_runs (run_id, round_id, variant_id, replay_id, split, seed, passed, report, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(uuidv7(this.now().getTime()), input.roundId, input.variantId, input.replayId, Number(replay.holdout) === 1 ? 'holdout' : 'validation', input.seed,
        input.passed === null ? null : input.passed ? 1 : 0, JSON.stringify(input.report ?? null), input.error, this.now().toISOString())
  }

  /** Scores the variant from its runs; for a child, also G5 and the promotion decision. */
  judge(roundId: string, variantId: string): { verdict: 'baseline' | 'kept' | 'promoted' | 'stopped' | 'wait', reason: string } {
    return transaction(this.db, () => {
      const round = this.round(roundId)
      const { evolve } = this.policy.current().policy
      const runs = this.db.prepare(`
        SELECT r.split, r.passed, p.task_class FROM evolve_runs r JOIN replays p ON p.replay_id = r.replay_id
        WHERE r.variant_id = ? AND r.passed IS NOT NULL
      `).all(variantId)
      const validation = runs.filter(r => r.split === 'validation')
      const holdout = runs.filter(r => r.split === 'holdout')
      if (validation.length === 0 || holdout.length === 0) return { verdict: 'wait', reason: `${validation.length} validation and ${holdout.length} holdout runs recorded` }
      const scores: Record<string, number> = {}
      for (const cls of new Set(validation.map(r => String(r.task_class)))) scores[cls] = rate(validation.filter(r => r.task_class === cls))
      const holdoutRate = rate(holdout)
      this.archive.score(variantId, scores)
      this.db.prepare('UPDATE evolve_archive SET holdout = ? WHERE variant_id = ?').run(holdoutRate, variantId)
      const validationMean = mean(scores)
      this.db.prepare('INSERT INTO evolve_gap (variant_id, validation, holdout, at) VALUES (?, ?, ?, ?)').run(variantId, validationMean, holdoutRate, this.now().toISOString())
      if (variantId === round.parentId) return { verdict: 'baseline', reason: `parent scored: validation ${validationMean.toFixed(2)}, holdout ${holdoutRate.toFixed(2)}` }

      // G5 on gains over the live skill's own scores: validation rising while the holdout does not is
      // overfitting; a holdout set that is simply harder than the validation set is not.
      const root = this.db.prepare(`
        SELECT g.validation, g.holdout FROM evolve_gap g JOIN evolve_archive a ON a.variant_id = g.variant_id
        WHERE a.name = ? AND a.parent_id IS NULL ORDER BY g.round DESC LIMIT 1
      `).get(round.skill)
      const base = { validation: Number(root?.validation ?? 0), holdout: Number(root?.holdout ?? 0) }
      const series = this.db.prepare(`
        SELECT g.validation, g.holdout FROM evolve_gap g JOIN evolve_archive a ON a.variant_id = g.variant_id
        WHERE a.name = ? AND a.parent_id IS NOT NULL AND g.at >= ? ORDER BY g.round
      `).all(round.skill, this.searchStart()).map(r => ({ validation: Number(r.validation) - base.validation, holdout: Number(r.holdout) - base.holdout }))
      const gap = gapCheck(series, evolve.maxGap, evolve.gapRisingRounds)
      if (gap.stop) {
        const holdoutCount = this.holdoutCount()
        this.db.prepare("INSERT INTO kernel_state (key, value) VALUES ('evolve_stopped', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(JSON.stringify({ reason: gap.reason, holdoutCount, at: this.now().toISOString() }))
        this.ledger.append({ kind: 'evolve.stopped', actor: 'evolve', subject: round.skill, data: { reason: gap.reason } })
        return { verdict: 'stopped', reason: `G5: ${gap.reason}; the search waits for new held-out replays` }
      }

      const parent = this.db.prepare('SELECT scores, holdout FROM evolve_archive WHERE variant_id = ?').get(round.parentId)!
      const parentScores = JSON.parse(String(parent.scores)) as Scores
      // Noise is what one flipped run can move each measure: a class's rate, the mean over classes, the holdout.
      const runsIn = (cls: string) => validation.filter(r => r.task_class === cls).length
      const classes = Object.keys(scores)
      const meanNoise = 1 / (Math.min(...classes.map(runsIn)) * classes.length) + 1e-9
      const gain = validationMean - mean(parentScores)
      const regressed = classes.filter(cls => cls in parentScores && scores[cls]! < parentScores[cls]! - 1 / runsIn(cls) - 1e-9)
      const holdoutDrop = Number(parent.holdout) - holdoutRate - 1 / holdout.length - 1e-9
      const front = paretoFront(this.archive.variants('skill', round.skill).filter(v => v.status !== 'retired'))
      const summary = `validation ${validationMean.toFixed(2)} vs parent ${mean(parentScores).toFixed(2)}, holdout ${holdoutRate.toFixed(2)} vs ${Number(parent.holdout).toFixed(2)}`
      const blocked = gain <= meanNoise ? 'no gain beyond noise'
        : regressed.length > 0 ? `regressed ${regressed.join(', ')}`
          : holdoutDrop > 0 ? 'the hidden holdout dropped'
            : !front.includes(variantId) ? 'not on the Pareto front'
              : this.db.prepare("SELECT 1 FROM evolve_rollouts r JOIN evolve_archive a ON a.variant_id = r.variant_id WHERE a.name = ? AND r.stage IN ('shadow', 'share')").get(round.skill) ? 'another variant of this skill is in rollout'
                : null
      if (blocked !== null) return { verdict: 'kept', reason: `kept in the archive: ${blocked} (${summary})` }
      this.db.prepare("UPDATE evolve_archive SET status = 'promoted', reason = ? WHERE variant_id = ?").run(summary, variantId)
      const rolloutId = this.rollouts.start(variantId, mean(parentScores))
      return { verdict: 'promoted', reason: `promoted to a shadow rollout ${rolloutId.slice(-8)} (${summary})` }
    })
  }

  /** A rollout observation: the variant's pass rate on fresh validation runs. */
  observe(rolloutId: string, passed: number, total: number): { event: 'hold' | 'advance' | 'rollback' | 'done', reason: string } {
    return transaction(this.db, () => {
      const step = this.rollouts.observe(rolloutId, passed / total, this.policy.current().policy.evolve)
      return { event: step.event, reason: step.reason }
    })
  }

  /** A harness change the mutation proposed: recorded, and drafted as a branch when Policy names the repository. */
  harness(input: { roundId: string, title: string, problem: string, proposal: string }): { proposalId: string | null, branch: string | null, refused: string | null } {
    const round = this.round(input.roundId)
    const { evolve } = this.policy.current().policy
    const failures = this.failures(round.parentId).map(f => f.request.split('\n')[0]!.slice(0, 160))
    const body = proposalText({ title: input.title, problem: input.problem, proposal: input.proposal, skill: round.skill, failures })
    const proposalId = uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)
    let branch: string | null = null
    if (evolve.harnessRepo !== null) {
      try {
        branch = draftHarnessBranch({ repo: evolve.harnessRepo, id: proposalId, title: input.title, body, at: this.now() })
      } catch (error) {
        return { proposalId: null, branch: null, refused: `could not draft the branch: ${String(error).slice(0, 300)}` }
      }
    }
    this.db.prepare('INSERT INTO evolve_harness (proposal_id, round_id, title, body, branch, at) VALUES (?, ?, ?, ?, ?, ?)').run(proposalId, input.roundId, input.title, body, branch, this.now().toISOString())
    this.ledger.append({ kind: 'evolve.harness', actor: 'evolve', subject: proposalId, data: { round: input.roundId, title: input.title, branch } })
    this.digest(`Evolve proposes a harness change: ${input.title}. ${branch ? `Branch ${branch} in ${evolve.harnessRepo} holds the PR text; nothing was applied.` : 'Recorded only (Policy evolve.harnessRepo is not set).'}`, `evolve-harness:${proposalId}`)
    return { proposalId, branch, refused: null }
  }

  /** Ends the round with its one digest line. */
  done(roundId: string, stoppedBy: string | null): string {
    return transaction(this.db, () => {
      const round = this.round(roundId)
      const child = round.childId === null ? null : this.db.prepare('SELECT status, reason, scores FROM evolve_archive WHERE variant_id = ?').get(round.childId) ?? null
      const outcome = child === null ? 'no child proposed'
        : child.status === 'rejected' ? `child refused (${String(child.reason)})`
          : child.status === 'promoted' ? `child promoted to a shadow rollout (${String(child.reason)})`
            : child.scores === null ? 'child not scored' : 'child kept in the archive'
      const stopped = this.stopped()
      const line = `Evolve (${round.skill}): ${outcome}${stoppedBy ? `; stopped early: ${stoppedBy}` : ''}${stopped ? `; search stopped: ${stopped}` : ''}.`
      this.db.prepare("UPDATE evolve_rounds SET state = 'done', outcome = ?, ended_at = ? WHERE round_id = ?").run(line, this.now().toISOString(), roundId)
      this.ledger.append({ kind: 'evolve.round-done', actor: 'evolve', subject: roundId, data: { line } })
      this.digest(line, `evolve:${roundId}`)
      return line
    })
  }

  /** Why the search is stopped (G5), or null. New held-out replays since the stop resume it. */
  stopped(): string | null {
    const row = this.db.prepare("SELECT value FROM kernel_state WHERE key = 'evolve_stopped'").get()
    if (!row) return null
    const state = JSON.parse(String(row.value)) as { reason: string, holdoutCount: number }
    if (this.holdoutCount() > state.holdoutCount) {
      this.db.prepare("DELETE FROM kernel_state WHERE key = 'evolve_stopped'").run()
      return null
    }
    return state.reason
  }

  private work(roundId: string, policy: Policy): EvolveWork {
    const round = this.round(roundId)
    const skill = this.db.prepare('SELECT description, scope FROM skills WHERE name = ?').get(round.skill)!
    const parent = this.db.prepare('SELECT body, scores FROM evolve_archive WHERE variant_id = ?').get(round.parentId)!
    const { validation, holdout } = this.replaysFor(JSON.parse(String(skill.scope)) as SkillScope)
    const observe = this.rollouts.live().map(r => ({
      ...r, body: String(this.db.prepare('SELECT body FROM evolve_archive WHERE variant_id = ?').get(r.variantId)!.body),
      replays: this.replaysFor(this.scopeOfVariant(r.variantId)).validation.slice(0, policy.evolve.observeReplays),
    }))
    return {
      roundId, skill: { name: round.skill, description: String(skill.description) },
      parent: { variantId: round.parentId, body: String(parent.body), evaluated: parent.scores !== null },
      failures: this.failures(round.parentId), validation, holdout,
      seeds: policy.evolve.seeds, effort: learningSettings(policy).effort, minutes: learningSettings(policy).replayMinutes, observe,
    }
  }

  /** Expected gain × usage: loads in the last 30 days times room above the best score (0.5 when unscored). */
  private target(policy: Policy): string | null {
    const since = new Date(this.now().getTime() - USAGE_DAYS * 86_400_000).toISOString()
    let best: { name: string, value: number } | null = null
    for (const s of this.db.prepare("SELECT name, scope FROM skills WHERE status = 'active' AND locked = 0").all()) {
      const name = String(s.name)
      const { validation, holdout } = this.replaysFor(JSON.parse(String(s.scope)) as SkillScope)
      if (validation.length < policy.learner.minReplays || holdout.length === 0) continue
      if (this.db.prepare("SELECT 1 FROM evolve_rollouts r JOIN evolve_archive a ON a.variant_id = r.variant_id WHERE a.name = ? AND r.stage IN ('shadow', 'share')").get(name)) continue
      const loads = Number(this.db.prepare('SELECT COUNT(*) AS n FROM skill_loads WHERE skill = ? AND at >= ?').get(name, since)!.n)
      const scored = this.archive.variants('skill', name).filter(v => v.scores !== null && v.status !== 'retired').map(v => mean(v.scores!))
      const room = 1 - (scored.length > 0 ? Math.max(...scored) : 0.5)
      const value = (loads + 1) * room
      if (room > 0 && (best === null || value > best.value)) best = { name, value }
    }
    return best?.name ?? null
  }

  /** The live library body joins the archive as a root when no variant has it; then a parent by clade productivity. */
  private parentFor(skill: string): string {
    const live = this.library.body(skill) ?? ''
    const existing = this.db.prepare("SELECT variant_id FROM evolve_archive WHERE target = 'skill' AND name = ? AND body = ? AND status != 'rejected' ORDER BY rowid DESC LIMIT 1").get(skill, live.trim())
    if (!existing) return this.archive.add({ target: 'skill', name: skill, parentId: null, body: live.trim() })
    const variants = this.archive.variants('skill', skill)
    const unscored = variants.find(v => v.scores === null && v.status !== 'retired' && v.id === String(existing.variant_id))
    if (unscored) return unscored.id
    return selectParent(variants) ?? String(existing.variant_id)
  }

  private replaysFor(scope: SkillScope): { validation: Replay[], holdout: Replay[] } {
    const rows = this.db.prepare(`
      SELECT r.replay_id, r.request, r.repo_path, r.base_commit, r.checks, r.project, t.site_id, r.task_class, r.holdout
      FROM replays r LEFT JOIN tickets t ON t.ticket_id = r.ticket_id ORDER BY r.created_at DESC
    `).all()
      .filter(r => inScope(scope, { project: String(r.project), site: r.site_id == null ? null : String(r.project), taskClass: String(r.task_class) }))
    const view = (r: Record<string, unknown>): Replay => ({
      site: r.site_id == null ? null : String(r.project), taskClass: String(r.task_class), replayId: String(r.replay_id), request: String(r.request), repoPath: String(r.repo_path), baseCommit: String(r.base_commit), checks: JSON.parse(String(r.checks)) as Replay['checks'],
    })
    return {
      validation: rows.filter(r => Number(r.holdout) === 0).slice(0, MAX_VALIDATION).map(view),
      holdout: rows.filter(r => Number(r.holdout) === 1).slice(0, MAX_HOLDOUT).map(view),
    }
  }

  /** The parent's failed validation runs, newest first: what the mutation may see. Holdout runs never leave the kernel. */
  private failures(variantId: string): EvolveWork['failures'] {
    return this.db.prepare(`
      SELECT p.request, r.report FROM evolve_runs r JOIN replays p ON p.replay_id = r.replay_id
      WHERE r.variant_id = ? AND r.split = 'validation' AND r.passed = 0 ORDER BY r.at DESC LIMIT 3
    `).all(variantId).map((r) => {
      const report = JSON.parse(String(r.report ?? 'null')) as { checks?: Array<{ id: string, output: string, met: boolean }> } | null
      return { request: String(r.request), checks: (report?.checks ?? []).filter(c => !c.met).map(c => ({ id: c.id, output: c.output.slice(-1500) })) }
    })
  }

  private scopeOfVariant(variantId: string): SkillScope {
    const row = this.db.prepare('SELECT s.scope FROM evolve_archive a JOIN skills s ON s.name = a.name WHERE a.variant_id = ?').get(variantId)
    return row ? JSON.parse(String(row.scope)) as SkillScope : {}
  }

  /** What a rollout stage serves: a share through the library's `variant.json`, `all` as an admission, a rollback as nothing. */
  private serve(variantId: string, state: RolloutState): void {
    const v = this.db.prepare('SELECT name, body FROM evolve_archive WHERE variant_id = ?').get(variantId)!
    const name = String(v.name)
    if (state.stage === 'share') {
      this.library.serveVariant(name, { variantId, share: state.share, body: String(v.body) })
      return
    }
    this.library.serveVariant(name, null)
    if (state.stage === 'all') {
      const skill = this.db.prepare('SELECT description, scope FROM skills WHERE name = ?').get(name)!
      this.library.write({ kind: 'admit', name, description: String(skill.description), scope: JSON.parse(String(skill.scope)) as SkillScope, body: String(v.body), candidateId: null, evidence: { evolve: variantId } })
    }
  }

  private canaries(): string[] {
    try {
      return canaryTokens(prepareEvaluator(this.evaluatorRoot(), this.forbidden()).canaries)
    } catch (error) {
      // An evaluator inside a readable folder is a configuration fault: refuse every variant rather than search blind.
      this.ledger.append({ kind: 'evolve.evaluator-refused', actor: 'evolve', data: { error: String(error).slice(0, 500) } })
      throw error
    }
  }

  private holdoutCount(): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM replays WHERE holdout = 1').get()!.n)
  }

  /** The current search began after the last G5 stop was lifted (or ever). */
  private searchStart(): string {
    const row = this.db.prepare("SELECT at FROM ledger WHERE kind = 'evolve.stopped' ORDER BY seq DESC LIMIT 1").get()
    return row ? String(row.at) : ''
  }

  private round(roundId: string): { skill: string, parentId: string, childId: string | null } {
    const row = this.db.prepare('SELECT skill, parent_id, child_id FROM evolve_rounds WHERE round_id = ?').get(roundId)
    if (!row) throw new Error(`no Evolve round ${roundId}`)
    return { skill: String(row.skill), parentId: String(row.parent_id), childId: row.child_id === null ? null : String(row.child_id) }
  }
}

function rate(runs: ReadonlyArray<Record<string, unknown>>): number {
  return runs.filter(r => Number(r.passed) === 1).length / Math.max(1, runs.length)
}

function mean(scores: Scores): number {
  const values = Object.values(scores)
  return values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)
}

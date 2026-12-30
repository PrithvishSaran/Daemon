import type { DatabaseSync } from 'node:sqlite'
import { type LearnerPolicy, learningSettings, type SkillScope } from '@daemon/contract'
import { localDay } from '../budget/meter.ts'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { inScope, judge, type PairedResult } from './gates.ts'
import type { Library } from './library.ts'
import { driftAlarms, retentionDue } from './drift.ts'
import type { Maintenance } from './maintain.ts'
import type { ReplayCheck } from './replays.ts'

const CLAIM_LEASE_MS = 2 * 3_600_000

export interface ArmSkill {
  readonly name: string
  readonly description: string
  readonly body: string
}

export interface ConsolidateWork {
  readonly runId: string
  readonly seeds: number
  readonly effort: LearnerPolicy['effort']
  readonly minutes: number
  readonly candidates: Array<{
    readonly candidateId: string
    readonly skill: string
    /** The library as it would be with the candidate, and as it is (null: no such skill yet). */
    readonly withSkill: ArmSkill
    readonly withoutSkill: ArmSkill | null
    readonly replays: Array<{ site: string | null, taskClass: string, replayId: string, request: string, repoPath: string, baseCommit: string, checks: ReplayCheck[], runs: { with: number, without: number } }>
  }>
  readonly retention: Array<{ site: string | null, taskClass: string, replayId: string, request: string, repoPath: string, baseCommit: string, checks: ReplayCheck[] }>
}

/**
 * Consolidate's kernel half: a run a night, opened on the clock while learning is on;
 * the work list (staged candidates in order, each with its in-scope, non-held-out replays and what
 * the library would look like with and without it, up to the night's edit budget); judging a
 * candidate from its recorded runs (G2–G3, narrowing once, the rejected buffer) and writing the
 * library on admission; and the night's one digest line. With today's learning budget spent the
 * run is skipped at once and the digest says so.
 */
export class Consolidate {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly library: Library
  private readonly now: () => Date
  private readonly learningSpent: () => number
  private readonly digest: (text: string, key: string) => void
  private readonly maintenance: Pick<Maintenance, 'run'> | null

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, library: Library, now: () => Date
    /** Counters, demotion and archiving at the start of each night. */
    maintenance?: Pick<Maintenance, 'run'>
    /** Today's learner spend in weekly-%. */
    learningSpent: () => number
    /** A `digest` item for the owner. */
    digest: (text: string, key: string) => void
  }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.library = deps.library
    this.now = deps.now
    this.learningSpent = deps.learningSpent
    this.digest = deps.digest
    this.maintenance = deps.maintenance ?? null
  }

  /** Called by the clock. */
  tick(at: Date): void {
    const { policy } = this.policy.current()
    if (!policy.learner.enabled) return
    const [h, m] = policy.learner.consolidateAt.split(':').map(Number) as [number, number]
    if (at.getHours() * 60 + at.getMinutes() < h * 60 + m) return
    const day = localDay(at)
    if (this.db.prepare('SELECT 1 FROM consolidate_runs WHERE day = ?').get(day)) return
    const cap = learningSettings(policy).capPct
    const spent = this.learningSpent()
    const skipped = cap !== null && spent >= cap
    const runId = uuidv7(at.getTime())
    transaction(this.db, () => {
      this.db.prepare('INSERT INTO consolidate_runs (run_id, day, state, opened_at, ended_at, summary) VALUES (?, ?, ?, ?, ?, ?)')
        .run(runId, day, skipped ? 'skipped' : 'due', at.toISOString(), skipped ? at.toISOString() : null, skipped ? JSON.stringify({ reason: 'budget' }) : null)
      this.ledger.append({ kind: 'learn.consolidate', actor: 'clock', subject: runId, data: { day, state: skipped ? 'skipped' : 'due' } })
      if (skipped) this.digest(`Learning: nothing tonight; today's learning budget (${cap} weekly-%) is used up.`, `learn:${day}`)
    })
  }

  /** The night's work for the host, or null when no run is due. */
  claim(): ConsolidateWork | null {
    return transaction(this.db, () => {
      // A night whose host went away is taken up again after the lease; its recorded runs are kept.
      const stale = new Date(this.now().getTime() - CLAIM_LEASE_MS).toISOString()
      const run = this.db.prepare("SELECT run_id FROM consolidate_runs WHERE state = 'due' OR (state = 'running' AND claimed_at < ?) ORDER BY opened_at LIMIT 1").get(stale)
      if (!run) return null
      const runId = String(run.run_id)
      this.db.prepare("UPDATE consolidate_runs SET state = 'running', claimed_at = ? WHERE run_id = ?").run(this.now().toISOString(), runId)
      const maintained = this.maintenance?.run() ?? { demoted: [], archived: [] }
      this.db.prepare('UPDATE consolidate_runs SET summary = ? WHERE run_id = ?').run(JSON.stringify(maintained), runId)
      return this.work(runId)
    })
  }

  /** The work list of a running run (also after a host restart). */
  work(runId: string): ConsolidateWork {
    const learner = learningSettings(this.policy.current().policy)
    const edits = Number(this.db.prepare('SELECT edits FROM consolidate_runs WHERE run_id = ?').get(runId)?.edits ?? 0)
    const replays = this.db.prepare(`
      SELECT r.replay_id, r.request, r.repo_path, r.base_commit, r.checks, r.project, t.site_id, r.task_class
      FROM replays r LEFT JOIN tickets t ON t.ticket_id = r.ticket_id
      WHERE r.holdout = 0 ORDER BY r.created_at
    `).all().map(r => ({
      project: String(r.project), site: r.site_id == null ? null : String(r.project), taskClass: String(r.task_class),
      replayId: String(r.replay_id), request: String(r.request), repoPath: String(r.repo_path), baseCommit: String(r.base_commit),
      checks: JSON.parse(String(r.checks)) as ReplayCheck[],
    }))
    const staged = this.db.prepare("SELECT candidate_id, kind, skill, description, delta, scope FROM candidates WHERE status = 'staged' ORDER BY created_at").all()
      .map((c) => {
        const scope = JSON.parse(String(c.scope)) as SkillScope
        return { c, mine: replays.filter(r => inScope(scope, r)) }
      })
    // Stable sort: equal evidence keeps the oldest first.
    if (learner.strongestFirst) staged.sort((a, b) => b.mine.length - a.mine.length)
    const candidates: ConsolidateWork['candidates'] = []
    for (const { c, mine } of staged) {
      if (candidates.length >= Math.max(0, learner.editBudget - edits)) break
      if (mine.length < learner.minReplays) continue
      const arms = this.arms({ kind: String(c.kind), skill: String(c.skill), description: String(c.description), delta: String(c.delta) })
      if (arms === null) continue
      const counts = this.runCounts(String(c.candidate_id))
      candidates.push({
        candidateId: String(c.candidate_id), skill: String(c.skill), ...arms,
        replays: mine.map(({ project: _project, ...r }) => ({
          ...r, runs: counts.get(r.replayId) ?? { with: 0, without: 0 },
        })),
      })
    }
    const due = new Set(retentionDue(this.db, this.now(), learner.retentionPerNight))
    const retention = replays.filter(r => due.has(r.replayId)).map(({ project: _project, ...r }) => r)
    return { runId, seeds: learner.seeds, effort: learner.effort, minutes: learner.replayMinutes, candidates, retention }
  }

  /** G2–G3 over the candidate's recorded runs, then admit, narrow, reject, or wait for more runs. */
  judgeCandidate(runId: string, candidateId: string): { verdict: 'admit' | 'narrow' | 'reject' | 'wait', reason: string } {
    return transaction(this.db, () => {
      const c = this.db.prepare("SELECT * FROM candidates WHERE candidate_id = ? AND status = 'staged'").get(candidateId)
      if (!c) throw new Error(`no staged candidate ${candidateId}`)
      const learner = learningSettings(this.policy.current().policy)
      const scope = JSON.parse(String(c.scope)) as SkillScope
      const runs = this.db.prepare(`
        SELECT r.replay_id, p.project, t.site_id, p.task_class, r.arm, r.passed
        FROM replay_runs r JOIN replays p ON p.replay_id = r.replay_id LEFT JOIN tickets t ON t.ticket_id = p.ticket_id
        WHERE r.candidate_id = ? AND r.passed IS NOT NULL AND p.holdout = 0
      `).all(candidateId)
      const byReplay = new Map<string, PairedResult & { with: boolean[], without: boolean[] }>()
      for (const r of runs) {
        const key = String(r.replay_id)
        const entry = byReplay.get(key) ?? { replayId: key, project: String(r.project), site: r.site_id == null ? null : String(r.project), taskClass: String(r.task_class), with: [], without: [] }
        entry[r.arm === 'with' ? 'with' : 'without'].push(r.passed === 1)
        byReplay.set(key, entry)
      }
      const verdict = judge([...byReplay.values()].filter(r => inScope(scope, r)), { seeds: learner.seeds, minReplays: learner.minReplays, alreadyNarrowed: c.narrowed_from !== null, scope })
      const evidence = { replays: [...byReplay.keys()], reason: verdict.reason, ...'gain' in verdict ? { gain: verdict.gain } : {} }
      const at = this.now().toISOString()
      if (verdict.verdict === 'admit') {
        const arms = this.arms({ kind: String(c.kind), skill: String(c.skill), description: String(c.description), delta: String(c.delta) })!
        const finalScope = c.kind === 'skill-scope' ? scope : c.kind === 'skill-add' ? scope : this.currentScope(String(c.skill)) ?? scope
        this.library.write({ kind: 'admit', name: String(c.skill), description: arms.withSkill.description, scope: finalScope, body: arms.withSkill.body, candidateId, evidence })
        this.db.prepare("UPDATE candidates SET status = 'admitted', reason = ?, decided_at = ? WHERE candidate_id = ?").run(verdict.reason, at, candidateId)
        this.db.prepare('UPDATE consolidate_runs SET edits = edits + 1 WHERE run_id = ?').run(runId)
      } else if (verdict.verdict === 'narrow') {
        this.db.prepare("UPDATE candidates SET status = 'narrowed', reason = ?, decided_at = ? WHERE candidate_id = ?").run(verdict.reason, at, candidateId)
        const narrowedId = uuidv7(this.now().getTime())
        this.db.prepare(`
          INSERT INTO candidates (candidate_id, episode_id, kind, skill, description, delta, scope, "check", evidence, origins, delta_hash, status, narrowed_from, created_at)
          SELECT ?, episode_id, kind, skill, description, delta, ?, "check", evidence, origins, delta_hash, 'staged', candidate_id, ? FROM candidates WHERE candidate_id = ?
        `).run(narrowedId, JSON.stringify(verdict.scope), at, candidateId)
        this.ledger.append({ kind: 'learn.narrowed', actor: 'learner', subject: candidateId, data: { into: narrowedId, scope: verdict.scope, reason: verdict.reason } })
      } else if (verdict.verdict === 'reject') {
        this.db.prepare("UPDATE candidates SET status = 'rejected', buffered = 1, reason = ?, decided_at = ? WHERE candidate_id = ?").run(verdict.reason, at, candidateId)
        this.ledger.append({ kind: 'learn.rejected', actor: 'learner', subject: candidateId, data: { reason: verdict.reason } })
      }
      return { verdict: verdict.verdict, reason: verdict.reason }
    })
  }

  /** Ends the night and sends its one digest line. */
  done(runId: string, note: { replays: number, stoppedBy: string | null }): string {
    return transaction(this.db, () => {
      const run = this.db.prepare("SELECT day, claimed_at, summary FROM consolidate_runs WHERE run_id = ? AND state = 'running'").get(runId)
      if (!run) throw new Error(`no running Consolidate ${runId}`)
      const count = (status: string) => Number(this.db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE status = ? AND decided_at >= ?').get(status, String(run.claimed_at))!.n)
      const maintained = (run.summary === null ? { demoted: [], archived: [] } : JSON.parse(String(run.summary))) as { demoted: string[], archived: string[] }
      const summary = { demoted: maintained.demoted.length, archived: maintained.archived.length, admitted: count('admitted'), narrowed: count('narrowed'), rejected: Number(this.db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE buffered = 1 AND decided_at >= ?').get(String(run.claimed_at))!.n), waiting: Number(this.db.prepare("SELECT COUNT(*) AS n FROM candidates WHERE status = 'staged'").get()!.n), replays: note.replays, stoppedBy: note.stoppedBy }
      this.db.prepare("UPDATE consolidate_runs SET state = 'done', summary = ?, ended_at = ? WHERE run_id = ?").run(JSON.stringify(summary), this.now().toISOString(), runId)
      const kept = summary.demoted + summary.archived > 0 ? `, demoted ${summary.demoted}, archived ${summary.archived}` : ''
      const text = `Learning: admitted ${summary.admitted}, narrowed ${summary.narrowed}, rejected ${summary.rejected}, waiting ${summary.waiting}${kept}; ${summary.replays} replay runs${note.stoppedBy ? `; stopped early: ${note.stoppedBy}` : ''}.`
      const alarms = driftAlarms(this.db, this.now())
      this.db.prepare("INSERT INTO kernel_state (key, value) VALUES ('drift_alarms', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(alarms))
      for (const alarm of alarms) this.ledger.append({ kind: 'learn.drift', actor: 'learner', subject: alarm.curve, data: { text: alarm.text, culprit: alarm.culprit } })
      const line = [text, ...alarms.map(a => `Drift (${a.curve}): ${a.text}`)].join(' ')
      this.digest(line, `learn:${String(run.day)}`)
      this.ledger.append({ kind: 'learn.consolidated', actor: 'learner', subject: runId, data: summary })
      return line
    })
  }

  private arms(c: { kind: string, skill: string, description: string, delta: string }): { withSkill: ArmSkill, withoutSkill: ArmSkill | null } | null {
    if (c.kind === 'skill-add') return { withSkill: { name: c.skill, description: c.description, body: c.delta }, withoutSkill: null }
    const current = this.library.body(c.skill)
    const row = this.db.prepare("SELECT description FROM skills WHERE name = ? AND status = 'active'").get(c.skill)
    if (current === null || !row) return null
    const withoutSkill = { name: c.skill, description: String(row.description), body: current }
    if (c.kind === 'skill-scope') return { withSkill: withoutSkill, withoutSkill: null }
    return { withSkill: { ...withoutSkill, body: `${current}\n\n${c.delta.trim()}` }, withoutSkill }
  }

  private currentScope(name: string): SkillScope | null {
    const row = this.db.prepare('SELECT scope FROM skills WHERE name = ?').get(name)
    return row ? JSON.parse(String(row.scope)) as SkillScope : null
  }

  /** One query per selected candidate, independent of how many replays match. */
  private runCounts(candidateId: string): Map<string, { with: number, without: number }> {
    const rows = this.db.prepare(`
      SELECT replay_id, SUM(arm = 'with') AS enabled, SUM(arm = 'without') AS baseline
      FROM replay_runs WHERE candidate_id = ? AND passed IS NOT NULL GROUP BY replay_id
    `).all(candidateId)
    return new Map(rows.map(r => [String(r.replay_id), { with: Number(r.enabled), without: Number(r.baseline) }]))
  }
}

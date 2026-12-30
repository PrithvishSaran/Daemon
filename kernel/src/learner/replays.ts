import type { DatabaseSync } from 'node:sqlite'
import { type BatonContract, isHoldout } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'

export interface ReplayCheck {
  readonly id: string
  readonly command: string
  readonly expectExit: number
  readonly expectOutput?: string
  readonly timeoutSeconds: number
}

export interface ReplaySource {
  readonly ticketId: string
  readonly title: string
  readonly request: string
  readonly taskClass: string
  readonly checks: ReplayCheck[]
}

/**
 * Replays: finished campaigns with a known, executable outcome become frozen
 * tasks. The source is a delivered Ticket whose last verdict passed under a signed contract with at
 * least one command criterion; those commands are the replay's success check. The host freezes the
 * worktree (a bare clone with the task starting commit); a share of replays, chosen by hash, is held out in
 * `learn/eval/` and never used to admit (G5 is Evolve's).
 */
export class Replays {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.now = deps.now
  }

  /** Delivered campaigns that could become replays and are not yet. */
  sources(max: number): ReplaySource[] {
    const rows = this.db.prepare(`
      SELECT t.ticket_id, t.title, t.class, m.scope FROM tickets t JOIN mandates m ON m.ticket_id = t.ticket_id
      WHERE t.class = 'campaign' AND NOT EXISTS (SELECT 1 FROM replays r WHERE r.ticket_id = t.ticket_id)
        AND EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.ticket_id AND e.kind = 'delivered')
      ORDER BY t.created_at DESC LIMIT 50
    `).all()
    const out: ReplaySource[] = []
    for (const row of rows) {
      if (out.length >= max) break
      const ticketId = String(row.ticket_id)
      const verdict = this.db.prepare("SELECT result FROM checks WHERE ticket_id = ? AND kind = 'verdict' AND ended_at IS NOT NULL ORDER BY opened_at DESC LIMIT 1").get(ticketId)
      const contract = this.db.prepare('SELECT contract FROM baton_contracts WHERE ticket_id = ? AND signed_at IS NOT NULL ORDER BY rev DESC LIMIT 1').get(ticketId)
      if (verdict?.result !== 'pass' || !contract) continue
      const checks = (JSON.parse(String(contract.contract)) as BatonContract).criteria.flatMap(c => (c.check.kind === 'command'
        ? [{ id: c.id, command: c.check.command, expectExit: c.check.expectExit, ...c.check.expectOutput ? { expectOutput: c.check.expectOutput } : {}, timeoutSeconds: c.check.timeoutSeconds }]
        : []))
      if (checks.length === 0) continue
      const criteria = this.db.prepare('SELECT text FROM ticket_criteria WHERE ticket_id = ? AND rev = (SELECT MAX(rev) FROM ticket_criteria WHERE ticket_id = ?) ORDER BY idx').all(ticketId, ticketId)
      out.push({
        ticketId, title: String(row.title), taskClass: String(row.class), checks,
        request: [String(row.title), `Scope: ${String(row.scope)}`, ...criteria.map(c => `Done when: ${String(c.text)}`)].join('\n'),
      })
    }
    return out
  }

  /** The host froze the worktree; the replay is recorded, held out or not by hash. */
  add(input: { ticketId: string, baseCommit: string, repoPath: string, project: string, holdout: boolean }): string {
    const source = this.sources(50).find(s => s.ticketId === input.ticketId)
    if (!source) throw new Error(`Ticket ${input.ticketId} is not a replay source`)
    if (input.holdout !== isHoldout(input.ticketId, this.policy.current().policy.learner.holdoutShare)) throw new Error('holdout does not match the hash split')
    const replayId = uuidv7(this.now().getTime())
    // A Ticket on a site is that site's work: a worktree's folder name is always `work`.
    const site = this.db.prepare("SELECT s.name FROM tickets t JOIN sites s ON s.site_id = t.site_id WHERE t.ticket_id = ? AND s.kind = 'repo'").get(input.ticketId)
    const project = site === undefined ? input.project : String(site.name)
    this.db.prepare(`
      INSERT INTO replays (replay_id, ticket_id, title, request, base_commit, repo_path, checks, project, task_class, holdout, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(replayId, input.ticketId, source.title, source.request, input.baseCommit, input.repoPath, JSON.stringify(source.checks), project,
      source.taskClass, input.holdout ? 1 : 0, this.now().toISOString())
    this.ledger.append({ kind: 'learn.replay', actor: 'learner', subject: replayId, data: { ticket: input.ticketId, holdout: input.holdout, checks: source.checks.length } })
    return replayId
  }

  runStart(input: { replayId: string, candidateId: string | null, arm: 'with' | 'without', seed: number }): string {
    const runId = uuidv7(this.now().getTime())
    this.db.prepare('INSERT INTO replay_runs (run_id, replay_id, candidate_id, arm, seed, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, input.replayId, input.candidateId, input.arm, input.seed, this.now().toISOString())
    return runId
  }

  runEnd(input: { runId: string, passed: boolean | null, report: unknown, error: string | null }): void {
    transaction(this.db, () => {
      const changed = this.db.prepare('UPDATE replay_runs SET passed = ?, report = ?, error = ?, ended_at = ? WHERE run_id = ? AND ended_at IS NULL')
        .run(input.passed === null ? null : input.passed ? 1 : 0, JSON.stringify(input.report ?? null), input.error, this.now().toISOString(), input.runId).changes
      if (changed !== 1) throw new Error(`no open replay run ${input.runId}`)
    })
  }
}

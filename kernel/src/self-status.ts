import type { DatabaseSync } from 'node:sqlite'
import { learningModeLine, type Policy } from '@daemon/contract'
import { evolveGate } from './evolve/gate.ts'

/**
 * What daemon can do right now, read live for the Desk (`daemon_status`), so a question like "do you
 * have memory?" or "can you improve yourself?" is answered from the install's state, not guessed.
 * The owner gets the whole picture; anyone else only that these are the owner's settings.
 */
export interface SelfStatusDeps {
  readonly db: DatabaseSync
  readonly policy: () => { revision: number, policy: Policy }
  readonly now: () => Date
  readonly memory: (personId: string) => { pinned: number, stated: number, derived: number, messages: number }
  readonly level1: (personId: string) => { enabled: boolean, paused: boolean, lastRun: { kind: string, at: string, outcome: string } | null }
  readonly evolveStopped: () => string | null
}

export function selfStatus(deps: SelfStatusDeps, personId: string): string[] {
  const { db } = deps
  const person = db.prepare('SELECT class FROM persons WHERE person_id = ?').get(personId)
  if (person?.class !== 'owner') {
    return ['What daemon remembers and learns is set by its owner. For you it keeps this conversation and the open items in your Book; nothing else is stated here.']
  }
  const { revision, policy } = deps.policy()
  const m = deps.memory(personId)
  const l1 = deps.level1(personId)
  const count = (sql: string, ...args: string[]) => Number(db.prepare(sql).get(...args)!.n)
  const lastNight = db.prepare("SELECT day, summary FROM consolidate_runs WHERE state IN ('done', 'skipped') ORDER BY opened_at DESC LIMIT 1").get()
  const gate = evolveGate(db, policy, deps.now())
  const rollouts = count("SELECT COUNT(*) AS n FROM evolve_rollouts WHERE stage IN ('shadow', 'share')")
  const routines = count('SELECT COUNT(*) AS n FROM routines WHERE enabled = 1')
  return [
    `Settings: Policy revision ${revision}. Read any setting with daemon_status section "config"; change one with config_change (the owner approves each change with a button).`,
    `Memory across conversations: on (Level 0, no model calls; chat platforms and the app chat are both captured). Kept for the owner: ${m.stated} stated facts, ${m.pinned} pinned, ${m.derived} learned by the model, ${m.messages} messages. Anything the owner says to remember is kept until they ask to forget it.`,
    `Memory Level 1 (the model reads finished conversations and notes what it learned): ${l1.enabled ? (l1.paused ? 'on but paused (memory budget)' : 'on') : 'off; the owner turns it on with /memory on'}${l1.lastRun ? `; last run ${l1.lastRun.kind} ${l1.lastRun.at.slice(0, 16)} ${l1.lastRun.outcome}` : ''}.`,
    `Learning from its own work (skills from corrections and finished Tickets, tested on replays before use): ${policy.learner.enabled ? `on, nightly at ${policy.learner.consolidateAt}; mode ${learningModeLine(policy)}` : 'off; the owner picks a mode (low, efficient, high or custom) with Policy learner.enabled and learner.mode'}. Skills in use: ${count("SELECT COUNT(*) AS n FROM skills WHERE status = 'active'")}; lessons waiting for tests: ${count("SELECT COUNT(*) AS n FROM candidates WHERE status = 'staged'")}${lastNight ? `; last night ${String(lastNight.day)}: ${summaryText(lastNight.summary)}` : '; no night has run yet'}. /wrong <what went wrong> after a reply records a correction.`,
    `Self-improvement search (Evolve: revises skills, scores them on hidden tests, rolls out gradually with automatic rollback; code changes only as branches for a person): ${gate.open ? 'running' : `not running: ${gate.reason}`}${deps.evolveStopped() ? `; stopped: ${deps.evolveStopped()}` : ''}${rollouts > 0 ? `; ${rollouts} variant(s) in rollout` : ''}.`,
    'It never retrains the model; improvement is in memory, skills and settings.',
    `Background work: Tickets (quick, task, campaign). Recurring routines installed: ${routines}.`,
  ]
}

function summaryText(summary: unknown): string {
  if (summary === null || summary === undefined) return 'no summary'
  const s = JSON.parse(String(summary)) as { admitted?: number, rejected?: number, reason?: string }
  return s.reason ? `skipped (${s.reason})` : `admitted ${s.admitted ?? 0}, rejected ${s.rejected ?? 0}`
}

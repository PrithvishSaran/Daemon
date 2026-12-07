import type { DatabaseSync } from 'node:sqlite'
import type { ConsoleLearning, Policy } from '@daemon/contract'
import { LIMIT_LINES } from '../sites/sheet.ts'

/**
 * The daemon app's Learning page: what each learning loop has done, read from the tables those loops
 * write. Memory is about the owner only; everything here is the owner's own data.
 */

const FACTS_SHOWN = 15
const RUNS_SHOWN = 10
const CARDS_SHOWN = 10

export function consoleLearning(deps: { db: DatabaseSync, policy: () => Policy, now: () => Date }): ConsoleLearning {
  const { db } = deps
  const policy = deps.policy()
  const owner = db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
  const person = owner === undefined ? '' : String(owner.person_id)

  const byKind = Object.fromEntries(db.prepare("SELECT kind, COUNT(*) AS n FROM mem_facts WHERE person_id = ? AND status = 'active' GROUP BY kind").all(person)
    .map(r => [String(r.kind), Number(r.n)]))
  const facts = db.prepare("SELECT id, kind, origin, text, updated_at FROM mem_facts WHERE person_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT ?")
    .all(person, FACTS_SHOWN).map(r => ({ id: String(r.id), kind: String(r.kind), origin: String(r.origin), text: String(r.text), at: String(r.updated_at) }))
  const runs = db.prepare('SELECT kind, at, outcome, accepted, rejected FROM memory_runs WHERE person_id = ? ORDER BY at DESC LIMIT ?')
    .all(person, RUNS_SHOWN).map(r => ({ kind: String(r.kind), at: String(r.at), outcome: String(r.outcome), accepted: Number(r.accepted), rejected: Number(r.rejected) }))

  const cards = db.prepare('SELECT card_id, origin, state, text, created_at FROM lesson_cards ORDER BY created_at DESC LIMIT ?').all(CARDS_SHOWN)
    .map(r => ({ id: String(r.card_id), origin: String(r.origin), state: String(r.state), text: String(r.text), at: String(r.created_at) }))
  const rules = db.prepare(`
    SELECT r.rule_id, r.name, r.text, r.status, r.updated_at,
      (SELECT COUNT(*) FROM rule_marks m WHERE m.rule_id = r.rule_id AND m.mark = 'good') AS good,
      (SELECT COUNT(*) FROM rule_marks m WHERE m.rule_id = r.rule_id AND m.mark = 'harm') AS harm
    FROM house_rules r ORDER BY r.updated_at DESC LIMIT 30
  `).all().map(r => ({ id: String(r.rule_id), name: String(r.name), text: String(r.text), status: String(r.status), updatedAt: String(r.updated_at), good: Number(r.good), harm: Number(r.harm) }))

  const last = db.prepare('SELECT day, state, edits, ended_at FROM consolidate_runs ORDER BY day DESC LIMIT 1').get()
  const candidates = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM candidates GROUP BY status').all().map(r => [String(r.status), Number(r.n)]))
  const skills = db.prepare('SELECT name, description, status, helpful, harmful, updated_at FROM skills ORDER BY updated_at DESC LIMIT 30').all()
    .map(r => ({ name: String(r.name), description: String(r.description), status: String(r.status), helpful: Number(r.helpful), harmful: Number(r.harmful), updatedAt: String(r.updated_at) }))

  const sites = db.prepare('SELECT site_id, name, kind FROM sites WHERE retired_at IS NULL ORDER BY kind, name').all().map((s) => {
    const active = db.prepare("SELECT kind, key, value, seen FROM site_facts WHERE site_id = ? AND status = 'active'").all(String(s.site_id))
    return {
      name: String(s.name),
      kind: String(s.kind),
      facts: active.length,
      commands: active.filter(f => f.kind === 'command').map(f => String(f.key)),
      limits: active.filter(f => f.kind === 'limit').map(f => ({
        key: String(f.key), text: LIMIT_LINES[String(f.key) as keyof typeof LIMIT_LINES] ?? String(f.key), seen: Number(f.seen),
      })),
    }
  })

  const evolve = db.prepare('SELECT COUNT(*) AS n, MAX(opened_at) AS last FROM evolve_rounds').get()!
  return {
    at: deps.now().toISOString(),
    memory: { enabled: policy.memory.level1.enabled, total: Object.values(byKind).reduce((a, b) => a + b, 0), byKind, facts, runs },
    short: { enabled: policy.learner.short.enabled, cards, rules },
    nightly: {
      enabled: policy.learner.enabled,
      mode: policy.learner.mode,
      at: policy.learner.consolidateAt,
      lastRun: last ? { day: String(last.day), state: String(last.state), edits: Number(last.edits), endedAt: last.ended_at === null ? null : String(last.ended_at) } : null,
      episodes: Number(db.prepare('SELECT COUNT(*) AS n FROM learn_episodes').get()!.n),
      candidates,
      skills,
    },
    sites,
    evolve: { enabled: policy.evolve.enabled, rounds: Number(evolve.n), lastRoundAt: evolve.last === null ? null : String(evolve.last) },
  }
}

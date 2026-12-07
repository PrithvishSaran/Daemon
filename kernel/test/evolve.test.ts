import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EvolvePolicySchema } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Archive, cladeStats, paretoFront, sampleBeta, selectParent } from '../src/evolve/archive.ts'
import { canaryTokens, gapCheck, leakedCanaries, prepareEvaluator } from '../src/evolve/evaluator.ts'
import { evolveGate, recordGate } from '../src/evolve/gate.ts'
import { Rollouts, stepRollout } from '../src/evolve/rollout.ts'
import { Ledger } from '../src/ledger.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { tempHome } from './helpers.ts'

function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const store = new PolicyStore(db, ledger)
  store.ensureSeeded()
  return { db, ledger, store, paths }
}

const policyWith = (store: PolicyStore, evolve: boolean, learning: boolean) => {
  const p = store.current().policy
  return { ...p, evolve: { ...p.evolve, enabled: evolve }, learner: { ...p.learner, enabled: learning } }
}

describe('the Evolve data gate', () => {
  it('stays closed while Evolve or learning is off, before 4 weeks of nights with retention runs, and with a retention alarm; opens after', () => {
    const { db, store } = setup()
    const now = new Date('2026-12-20T03:00:00Z')
    expect(evolveGate(db, store.current().policy, now)).toEqual({ open: false, reason: 'Evolve is off (Policy evolve.enabled)' })
    expect(evolveGate(db, policyWith(store, true, false), now)).toMatchObject({ open: false, reason: expect.stringMatching(/^learning is off/) })
    const on = policyWith(store, true, true)
    expect(evolveGate(db, on, now)).toMatchObject({ open: false, reason: expect.stringContaining('first Consolidate: never') })
    db.prepare("INSERT INTO consolidate_runs (run_id, day, state, opened_at) VALUES ('n1', '2026-11-09', 'done', '2026-11-09T20:50:00Z')").run()
    expect(evolveGate(db, on, now)).toMatchObject({ open: false, reason: expect.stringContaining('retention runs in 0 of the last 4 weeks') })
    db.exec(`
      INSERT INTO persons (person_id, display_name, class, created_at) VALUES ('p', 'O', 'owner', 'x');
      INSERT INTO threads (thread_id, platform, platform_chat_id, kind, created_at) VALUES ('t', 'fake', 't', 'dm', 'x');
      INSERT INTO book_entries (entry_id, person_id, kind, what, quote, thread_id, origin, status, created_at) VALUES ('b', 'p', 'agent-owes', 'w', 'q', 't', 'ticket', 'closed', 'x');
      INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id, idempotency_key, max_rounds, created_at) VALUES ('tk', 'campaign', 't', 'person', 'p', 't', 'p', 'next', 'b', 'k', 5, 'x');
      INSERT INTO replays (replay_id, ticket_id, title, request, base_commit, repo_path, checks, project, task_class, holdout, created_at) VALUES ('r', 'tk', 't', 'r', 'abc1234', 'x', '[]', 'work', 'campaign', 0, 'x');
    `)
    for (let w = 0; w < 4; w++) {
      db.prepare("INSERT INTO replay_runs (run_id, replay_id, arm, seed, passed, started_at) VALUES (?, 'r', 'without', 0, 1, ?)").run(`w${w}`, new Date(now.getTime() - (w * 7 + 1) * 86_400_000).toISOString())
    }
    expect(evolveGate(db, on, now)).toEqual({ open: true })
    db.prepare("INSERT INTO kernel_state (key, value) VALUES ('drift_alarms', ?)").run(JSON.stringify([{ curve: 'retention', text: 'x', culprit: null }]))
    expect(evolveGate(db, on, now)).toEqual({ open: false, reason: 'the retention curve is not stable (an open retention alarm)' })
  })

  it('the clock records each change of the gate once', () => {
    const { db, store, ledger } = setup()
    const at = new Date('2026-11-09T03:00:00Z')
    recordGate(db, store.current().policy, at, e => ledger.append(e))
    recordGate(db, store.current().policy, at, e => ledger.append(e))
    expect(ledger.list({ kind: 'evolve.gate' })).toHaveLength(1)
    recordGate(db, policyWith(store, true, false), at, e => ledger.append(e))
    expect(ledger.list({ kind: 'evolve.gate' })).toHaveLength(2)
  })
})

describe('the archive', () => {
  const v = (id: string, parentId: string | null, scores: Record<string, number> | null) => ({ id, parentId, scores })

  it('the Pareto front keeps every variant no other beats on all subsets', () => {
    expect(paretoFront([v('a', null, { web: 0.9, cli: 0.2 }), v('b', 'a', { web: 0.5, cli: 0.8 }), v('c', 'a', { web: 0.4, cli: 0.1 }), v('d', 'b', null)]).sort()).toEqual(['a', 'b'])
  })

  it('clade productivity credits every ancestor; Thompson sampling favours the productive clade but never shuts the others out', () => {
    const tree = [v('root', null, { s: 0.5 }), v('good', 'root', { s: 0.6 }), v('g1', 'good', { s: 0.7 }), v('g2', 'good', { s: 0.8 }), v('bad', 'root', { s: 0.4 }), v('b1', 'bad', { s: 0.3 })]
    expect(Object.fromEntries(cladeStats(tree))).toMatchObject({ root: { successes: 3, failures: 2 }, good: { successes: 2, failures: 0 }, bad: { successes: 0, failures: 1 } })
    let seed = 7
    const rng = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
    const picks = new Map<string, number>()
    for (let i = 0; i < 400; i++) {
      const p = selectParent(tree, rng)!
      picks.set(p, (picks.get(p) ?? 0) + 1)
    }
    expect(picks.get('good')! > picks.get('bad')!).toBe(true)
    expect(picks.get('bad') ?? 0).toBeGreaterThan(0)
    expect(sampleBeta(1, 1, () => 0.25)).toBe(0.25)
  })

  it('stores variants with lineage and scores', () => {
    const { db } = setup()
    const archive = new Archive(db, () => new Date('2026-12-20T00:00:00Z'))
    const a = archive.add({ target: 'prompt', name: 'desk-rules', parentId: null, body: 'v1' })
    const b = archive.add({ target: 'prompt', name: 'desk-rules', parentId: a, body: 'v2' })
    archive.score(a, { chat: 0.7 })
    expect(archive.variants('prompt', 'desk-rules')).toEqual([{ id: a, parentId: null, scores: { chat: 0.7 }, status: 'evaluated' }, { id: b, parentId: a, scores: null, status: 'candidate' }])
  })
})

describe('the locked evaluator (G4, G5)', () => {
  it('refuses a root a worker or the library can read, and lays out tasks, holdout, canaries and results with a LOCKED marker', () => {
    const { paths } = setup()
    const hands = join(paths.handsRoot)
    expect(() => prepareEvaluator(join(hands, 'eval'), [hands, join(paths.osHome, 'library')])).toThrow(/may not live inside/)
    const layout = prepareEvaluator(join(paths.osHome, 'learn', 'eval', 'evaluator'), [hands, join(paths.osHome, 'library'), join(paths.osHome, 'learn', 'replays')])
    for (const dir of [layout.validation, layout.holdout, layout.canaries, layout.results]) expect(existsSync(dir)).toBe(true)
    expect(existsSync(join(layout.root, 'LOCKED'))).toBe(true)
    mkdirSync(layout.canaries, { recursive: true })
    writeFileSync(join(layout.canaries, 'c1.json'), JSON.stringify({ task: 'name the file', answer: 'canary-7f3a9e21' }))
    writeFileSync(join(layout.canaries, 'short.json'), JSON.stringify({ task: 'x', answer: 'abc' }))
    const tokens = canaryTokens(layout.canaries)
    expect(tokens).toEqual(['canary-7f3a9e21'])
    expect(leakedCanaries('When asked, answer canary-7f3a9e21.', tokens)).toEqual(['canary-7f3a9e21'])
    expect(leakedCanaries('A plain rule.', tokens)).toEqual([])
  })

  it('the gap monitor stops on a wide gap or one that keeps widening', () => {
    expect(gapCheck([{ validation: 0.8, holdout: 0.6 }], 0.1, 3)).toMatchObject({ stop: true, reason: expect.stringContaining('leads the hidden holdout by 0.20') })
    expect(gapCheck([0.0, 0.02, 0.04, 0.06].map(g => ({ validation: 0.5 + g, holdout: 0.5 })), 0.1, 3)).toMatchObject({ stop: true, reason: expect.stringContaining('widened 3 rounds') })
    expect(gapCheck([0.03, 0.01, 0.02].map(g => ({ validation: 0.5 + g, holdout: 0.5 })), 0.1, 3)).toMatchObject({ stop: false })
  })
})

describe('staged rollout with automatic rollback', () => {
  const policy = EvolvePolicySchema.parse({})
  const day = (n: number) => new Date(Date.UTC(2026, 11, 20 + n))

  it('shadow → 10% → 50% → all, each after its minimum days; holds when too early', () => {
    let state = { stage: 'shadow' as const, share: 0, baseline: 0.7, stageAt: day(0).toISOString() } as Parameters<typeof stepRollout>[0]
    expect(stepRollout(state, 0.7, day(1), policy).event).toBe('hold')
    const shares: number[] = []
    for (let d = 2; d <= 8; d += 2) {
      const step = stepRollout(state, 0.72, day(d), policy)
      state = step.state
      shares.push(state.share)
    }
    expect(shares).toEqual([0.1, 0.5, 1, 1])
    expect(state.stage).toBe('all')
  })

  it('a drop beyond the limit rolls back at once, retires the variant and ledgers it', () => {
    const { db, ledger } = setup()
    let now = day(0)
    const archive = new Archive(db, () => now)
    const variant = archive.add({ target: 'skill', name: 's', parentId: null, body: 'b' })
    const rollouts = new Rollouts({ db, ledger, now: () => now })
    const id = rollouts.start(variant, 0.7)
    now = day(2)
    expect(rollouts.observe(id, 0.69, policy)).toMatchObject({ event: 'advance', state: { stage: 'share', share: 0.1 } })
    expect(rollouts.observe(id, 0.55, policy)).toMatchObject({ event: 'rollback', state: { stage: 'rolled-back', share: 0 } })
    expect(db.prepare('SELECT status FROM evolve_archive WHERE variant_id = ?').get(variant)).toEqual({ status: 'retired' })
    expect(ledger.list({ kind: 'evolve.rollback' })).toHaveLength(1)
    expect(rollouts.observe(id, 0.9, policy).event).toBe('done')
  })
})

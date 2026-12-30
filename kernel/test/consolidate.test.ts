import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Consolidate } from '../src/learner/consolidate.ts'
import { inScope, judge, type PairedResult } from '../src/learner/gates.ts'
import { Library } from '../src/learner/library.ts'
import { LearnerStore } from '../src/learner/store.ts'
import { Ledger } from '../src/ledger.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { tempHome } from './helpers.ts'

const T = true
const F = false
const r = (replayId: string, project: string, w: boolean[], wo: boolean[], taskClass = 'campaign'): PairedResult => ({ replayId, project, taskClass, with: w, without: wo })
const opts = { seeds: 3, minReplays: 2, alreadyNarrowed: false, scope: {} }

describe('gates G2 and G3', () => {
  it('admits a candidate that helps and regresses nothing beyond one flipped run', () => {
    expect(judge([r('a', 'p', [T, T, T], [F, F, F]), r('b', 'p', [T, T, F], [T, T, T])], opts)).toMatchObject({ verdict: 'admit', gain: 1 / 3 })
  })

  it('helps 3 of 4 and regresses the 4th → narrowed to where it helped, never admitted as-is', () => {
    const results = [r('a', 'web', [T, T, T], [F, F, F]), r('b', 'web', [T, T, T], [F, F, T]), r('c', 'web', [T, T, F], [F, F, F]), r('d', 'cli', [F, F, F], [T, T, T])]
    expect(judge(results, opts)).toMatchObject({ verdict: 'narrow', scope: { projects: ['web'] } })
    // Not separable by project or task class: rejected.
    const tangled = results.map(x => ({ ...x, project: 'web' }))
    expect(judge(tangled, opts)).toMatchObject({ verdict: 'reject', reason: expect.stringContaining('no narrower scope') })
    // A narrowed candidate that still regresses is rejected, not narrowed again.
    expect(judge(results, { ...opts, alreadyNarrowed: true })).toMatchObject({ verdict: 'reject', reason: expect.stringContaining('after narrowing') })
  })

  it('no gain is a G2 reject; too few complete replays wait', () => {
    expect(judge([r('a', 'p', [T, F, F], [T, F, F]), r('b', 'p', [F, F, F], [F, F, F])], opts)).toMatchObject({ verdict: 'reject', reason: expect.stringMatching(/^G2/) })
    expect(judge([r('a', 'p', [T, T, T], [F, F, F]), r('b', 'p', [T], [F])], opts)).toMatchObject({ verdict: 'wait' })
  })

  it('scope matches project globs and task classes', () => {
    expect(inScope({ projects: ['web*'] }, { project: 'WebShop', taskClass: 'task' })).toBe(true)
    expect(inScope({ projects: ['web*'], taskClasses: ['campaign'] }, { project: 'webshop', taskClass: 'task' })).toBe(false)
    expect(inScope({}, { project: 'x', taskClass: 'quick' })).toBe(true)
  })
})

/** A kernel store with Policy, learner tables and replays over real Tickets; times are local. */
function setup(over: { cap?: number | null, mode?: 'low' | 'efficient' | 'high' | 'custom' } = {}) {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const policy = new PolicyStore(db, ledger)
  policy.ensureSeeded()
  const current = policy.current().policy
  policy.propose({ ...current, caps: { ...current.caps, learningDailyPct: over.cap ?? null }, learner: { ...current.learner, enabled: true, mode: over.mode ?? 'custom' } }, 'test', 'learning on')
  let at = new Date(2026, 10, 10, 2, 0).getTime()
  const now = () => new Date(at)
  const digests: string[] = []
  let spent = 0
  const library = new Library({ dir: join(paths.osHome, 'library'), db, ledger, now })
  const consolidate = new Consolidate({ db, ledger, policy, library, now, learningSpent: () => spent, digest: text => digests.push(text) })
  const store = new LearnerStore({ db, ledger, policy, now })
  db.exec(`
    INSERT INTO persons (person_id, class, display_name, created_at) VALUES ('p_o', 'owner', 'Eli', 'x');
    INSERT INTO threads (thread_id, platform, platform_chat_id, kind, created_at) VALUES ('fake:eli', 'fake', 'eli', 'dm', 'x');
  `)
  const replay = (id: string, project: string, holdout = 0) => {
    db.prepare(`INSERT INTO book_entries (entry_id, person_id, kind, what, quote, thread_id, origin, status, created_at) VALUES (?, 'p_o', 'agent-owes', 'w', 'q', 'fake:eli', 'ticket', 'closed', 'x')`).run(`b_${id}`)
    db.prepare(`INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id, idempotency_key, max_rounds, created_at)
      VALUES (?, 'campaign', 't', 'person', 'p_o', 'fake:eli', 'p_o', 'next', ?, ?, 5, 'x')`).run(`t_${id}`, `b_${id}`, `k_${id}`)
    db.prepare(`INSERT INTO replays (replay_id, ticket_id, title, request, base_commit, repo_path, checks, project, task_class, holdout, created_at)
      VALUES (?, ?, 't', 'do it', 'abc1234', 'C:/x', '[]', ?, 'campaign', ?, ?)`).run(id, `t_${id}`, project, holdout, `2026-11-0${id.length}`)
  }
  const { episodeId } = store.episode({ kind: 'ticket', ref: 't-1', trigger: 'multi-step', outcome: 'success', spans: [{ id: 's1', origin: 'agent', label: 'l', text: 'used baton_run to prove tests' }] })
  const stage = (skill: string, scope: { projects?: string[] } = {}) => store.stage(episodeId, [{ kind: 'skill-add', skill, description: 'Proving tests.', delta: `ANSWER=42 for ${skill}`, scope, check: 'tests pass', evidence: ['s1'] }])[0]!.candidateId!
  const record = (candidateId: string, replayId: string, arm: 'with' | 'without', passed: boolean[]) => {
    passed.forEach((p, seed) => consolidate['db'].prepare('INSERT INTO replay_runs (run_id, replay_id, candidate_id, arm, seed, passed, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`${candidateId}-${replayId}-${arm}-${seed}`, replayId, candidateId, arm, seed, p ? 1 : 0, 'x', 'x'))
  }
  return { db, ledger, library, consolidate, digests, replay, stage, record, advance: (h: number) => { at += h * 3_600_000 }, spend: (pct: number) => { spent = pct }, paths }
}

describe('learning modes', () => {
  const night = (mode: 'efficient' | 'high' | 'custom') => {
    const { consolidate, stage, replay } = setup({ mode })
    for (const [id, project] of [['r1', 'web'], ['r22', 'web'], ['r333', 'cli'], ['r4444', 'cli']] as const) replay(id, project)
    stage('weak', { projects: ['cli'] })
    stage('strong')
    consolidate.tick(new Date(2026, 10, 10, 2, 45))
    return consolidate.claim()!
  }

  it('custom keeps the oldest candidate first and the knobs as written', () => {
    expect(night('custom')).toMatchObject({ seeds: 3, effort: 'medium', minutes: 15, candidates: [{ skill: 'weak' }, { skill: 'strong' }] })
  })

  it('efficient tests the candidate with the most in-scope evidence first, on shorter replays', () => {
    const work = night('efficient')
    expect(work).toMatchObject({ seeds: 3, effort: 'medium', minutes: 15, candidates: [{ skill: 'strong' }, { skill: 'weak' }] })
    expect(work.candidates[0]!.replays).toHaveLength(4)
  })

  it('high runs five seeds at high effort', () => {
    expect(night('high')).toMatchObject({ seeds: 5, effort: 'high', minutes: 30 })
  })

  it("a mode's own budget applies even when caps.learningDailyPct is unset", () => {
    const { db, consolidate, digests, spend } = setup({ mode: 'efficient' })
    spend(1.5)
    consolidate.tick(new Date(2026, 10, 10, 2, 40))
    expect(db.prepare('SELECT state FROM consolidate_runs').all()).toEqual([{ state: 'skipped' }])
    expect(digests).toEqual(["Learning: nothing tonight; today's learning budget (1.5 weekly-%) is used up."])
  })
})

describe('Consolidate in the kernel', () => {
  it('with the learning budget spent, the night does nothing and the digest says so', () => {
    const { db, consolidate, digests, stage, replay, spend } = setup({ cap: 0.5 })
    replay('r1', 'web')
    replay('r22', 'web')
    stage('the-answer')
    spend(0.5)
    consolidate.tick(new Date(2026, 10, 10, 2, 40))
    expect(db.prepare('SELECT state, summary FROM consolidate_runs').all()).toEqual([{ state: 'skipped', summary: '{"reason":"budget"}' }])
    expect(consolidate.claim()).toBeNull()
    expect(digests).toEqual(["Learning: nothing tonight; today's learning budget (0.5 weekly-%) is used up."])
    expect(db.prepare("SELECT status FROM candidates").all()).toEqual([{ status: 'staged' }])
  })

  it('opens one run a night after consolidateAt; the work list holds staged candidates with their non-held-out, in-scope replays', () => {
    const { consolidate, stage, replay, record } = setup()
    replay('r1', 'web')
    replay('r22', 'web')
    replay('r333', 'web', 1)
    const candidate = stage('the-answer')
    consolidate.tick(new Date(2026, 10, 10, 2, 10))
    expect(consolidate.claim()).toBeNull()
    consolidate.tick(new Date(2026, 10, 10, 2, 31))
    consolidate.tick(new Date(2026, 10, 10, 2, 45))
    const work = consolidate.claim()!
    expect(work).toMatchObject({ seeds: 3, candidates: [{ candidateId: candidate, skill: 'the-answer', withSkill: { name: 'the-answer', body: 'ANSWER=42 for the-answer' }, withoutSkill: null }] })
    expect(work.candidates[0]!.replays.map(x => x.replayId)).toEqual(['r1', 'r22'])
    record(candidate, 'r1', 'with', [T, F])
    record(candidate, 'r22', 'without', [T])
    expect(consolidate.work(work.runId).candidates[0]!.replays.map(x => x.runs)).toEqual([
      { with: 2, without: 0 }, { with: 0, without: 1 },
    ])
    expect(consolidate.claim()).toBeNull()
  })

  it('the narrowed candidate is admitted with its narrower scope; the library is a git repo with the skill', () => {
    const { db, consolidate, digests, stage, replay, record, library, paths } = setup()
    for (const [id, project] of [['r1', 'web'], ['r22', 'web'], ['r333', 'web'], ['r4444', 'cli']] as const) replay(id, project)
    const first = stage('the-answer')
    consolidate.tick(new Date(2026, 10, 10, 2, 31))
    const night = consolidate.claim()!
    record(first, 'r1', 'with', [T, T, T]); record(first, 'r1', 'without', [F, F, F])
    record(first, 'r22', 'with', [T, T, T]); record(first, 'r22', 'without', [F, F, T])
    record(first, 'r333', 'with', [T, T, F]); record(first, 'r333', 'without', [F, F, F])
    record(first, 'r4444', 'with', [F, F, F]); record(first, 'r4444', 'without', [T, T, T])
    expect(consolidate.judgeCandidate(night.runId, first)).toMatchObject({ verdict: 'narrow' })
    expect(db.prepare("SELECT status FROM skills").all()).toEqual([])
    const narrowed = String(db.prepare("SELECT candidate_id FROM candidates WHERE narrowed_from = ?").get(first)!.candidate_id)
    expect(JSON.parse(String(db.prepare('SELECT scope FROM candidates WHERE candidate_id = ?').get(narrowed)!.scope))).toEqual({ projects: ['web'] })
    expect(consolidate.done(night.runId, { replays: 24, stoppedBy: null })).toBe('Learning: admitted 0, narrowed 1, rejected 0, waiting 1; 24 replay runs.')

    // The next night retests the narrowed candidate on its own scope only.
    consolidate.tick(new Date(2026, 10, 11, 2, 31))
    const next = consolidate['work'](consolidate.claim()!.runId)
    expect(next.candidates.map(c => [c.candidateId, c.replays.map(x => x.replayId)])).toEqual([[narrowed, ['r1', 'r22', 'r333']]])
    for (const id of ['r1', 'r22', 'r333']) { record(narrowed, id, 'with', [T, T, T]); record(narrowed, id, 'without', [F, F, F]) }
    expect(consolidate.judgeCandidate(next.runId, narrowed)).toMatchObject({ verdict: 'admit' })
    expect(db.prepare('SELECT name, scope, status, revision FROM skills').all()).toEqual([{ name: 'the-answer', scope: '{"projects":["web"]}', status: 'active', revision: 1 }])
    expect(library.body('the-answer')).toBe('ANSWER=42 for the-answer')
    expect(readFileSync(join(paths.osHome, 'library', 'the-answer', 'SKILL.md'), 'utf8')).toMatch(/^---\nname: the-answer\ndescription: "Proving tests\."\n---/)
    expect(existsSync(join(paths.osHome, 'library', '.git'))).toBe(true)
    expect(db.prepare("SELECT kind, skill, parents FROM learn_entries").all()).toEqual([{ kind: 'admit', skill: 'the-answer', parents: '[]' }])
    expect(db.prepare("SELECT status FROM candidates WHERE candidate_id = ?").get(first)).toEqual({ status: 'narrowed' })
    expect(digests).toHaveLength(1)
  })

  it('a rejected candidate enters the 30-day buffer; the edit budget caps the night', () => {
    const { db, consolidate, stage, replay, record } = setup()
    replay('r1', 'web')
    replay('r22', 'web')
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map(x => stage(`skill-${x}`))
    consolidate.tick(new Date(2026, 10, 10, 2, 31))
    const night = consolidate.claim()!
    expect(night.candidates).toHaveLength(3)
    for (const id of ['r1', 'r22']) { record(ids[0]!, id, 'with', [F, F, F]); record(ids[0]!, id, 'without', [F, F, F]) }
    expect(consolidate.judgeCandidate(night.runId, ids[0]!)).toMatchObject({ verdict: 'reject' })
    expect(db.prepare('SELECT status, buffered FROM candidates WHERE candidate_id = ?').get(ids[0]!)).toEqual({ status: 'rejected', buffered: 1 })
  })
})

describe('library maintenance', () => {
  it('demotes a skill whose loads go with failure, archives one unused for 30 days, spares a pinned one; the hands copy follows', async () => {
    const { db, ledger, paths, replay } = setup()
    const { Maintenance } = await import('../src/learner/maintain.ts')
    let at = new Date(2026, 10, 10, 2, 0).getTime()
    const now = () => new Date(at)
    const publish = join(paths.handsRoot, 'library')
    const library = new Library({ dir: join(paths.osHome, 'library'), publishDir: publish, db, ledger, now })
    const policy = new PolicyStore(db, ledger)
    const maintenance = new Maintenance({ db, policy, library, now })
    for (const name of ['harmful', 'unused', 'pinned']) library.write({ kind: 'admit', name, description: `About ${name}.`, scope: {}, body: `Body of ${name}.`, candidateId: null, evidence: {} })
    expect(readFileSync(join(publish, 'harmful', 'SKILL.md'), 'utf8')).toContain('Body of harmful.')
    for (const id of ['x1', 'x22', 'x333']) {
      replay(id, 'web')
      db.prepare("INSERT INTO ticket_events (ticket_id, kind, reason, actor, at) VALUES (?, 'stop', 'went wrong', 'owner', 'x')").run(`t_${id}`)
      db.prepare('INSERT INTO skill_loads (session_id, skill, ticket_id, at) VALUES (?, ?, ?, ?)').run(`s-${id}`, 'harmful', `t_${id}`, now().toISOString())
    }
    expect(maintenance.flag('pinned', 'pin')).toBe('pinned is pinned: never demoted or archived.')
    expect(maintenance.flag('nope', 'lock')).toBe('No skill nope. Send /skills to list them.')
    at += 31 * 86_400_000
    db.prepare('INSERT INTO skill_loads (session_id, skill, at) VALUES (?, ?, ?)').run('desk-1', 'harmful', now().toISOString())
    expect(maintenance.run()).toEqual({ demoted: ['harmful'], archived: ['unused'] })
    expect(db.prepare('SELECT name, status, harmful FROM skills ORDER BY name').all()).toEqual([
      { name: 'harmful', status: 'archived', harmful: 3 }, { name: 'pinned', status: 'active', harmful: 0 }, { name: 'unused', status: 'archived', harmful: 0 },
    ])
    expect(existsSync(join(paths.osHome, 'library', 'harmful'))).toBe(false)
    expect(existsSync(join(publish, 'unused'))).toBe(false)
    expect(existsSync(join(publish, 'pinned', 'SKILL.md'))).toBe(true)
    expect(maintenance.list()).toBe('Skills:\n- pinned (active, revision 2; 0 helpful, 0 harmful, pinned)\n- harmful (archived, revision 2; 0 helpful, 3 harmful)\n- unused (archived, revision 2; 0 helpful, 0 harmful)')
    expect(db.prepare("SELECT kind, skill FROM learn_entries WHERE kind != 'admit' ORDER BY kind").all()).toEqual([
      { kind: 'archive', skill: 'unused' }, { kind: 'demote', skill: 'harmful' }, { kind: 'pin', skill: 'pinned' },
    ])
  })
})


describe('lineage rollback', () => {
  it('rolling back a skill also rolls back the refinement built on it; other skills stay', () => {
    const { db, library, paths } = setup()
    const admitted = library.write({ kind: 'admit', name: 'base', description: 'Base.', scope: {}, body: 'Step one.', candidateId: null, evidence: {} })
    const refined = library.write({ kind: 'admit', name: 'base', description: 'Base.', scope: {}, body: 'Step one.\n\nStep two.', candidateId: null, evidence: {} })
    library.write({ kind: 'admit', name: 'other', description: 'Other.', scope: {}, body: 'Elsewhere.', candidateId: null, evidence: {} })
    expect(JSON.parse(String(db.prepare('SELECT parents FROM learn_entries WHERE entry_id = ?').get(refined)!.parents))).toEqual([admitted])

    // Undoing only the refinement returns the skill to its first version.
    const partial = library.rollback(refined, 'test')
    expect(partial.undone).toEqual([refined])
    expect(library.body('base')).toBe('Step one.')
    const again = library.write({ kind: 'admit', name: 'base', description: 'Base.', scope: {}, body: 'Step one.\n\nStep three.', candidateId: null, evidence: {} })
    expect(JSON.parse(String(db.prepare('SELECT parents FROM learn_entries WHERE entry_id = ?').get(again)!.parents))).toEqual([admitted])

    // Undoing the skill itself takes the later refinement with it.
    const whole = library.rollback(admitted, 'regressed retention')
    expect(whole.undone.sort()).toEqual([admitted, again].sort())
    expect(db.prepare('SELECT name, status FROM skills ORDER BY name').all()).toEqual([{ name: 'base', status: 'archived' }, { name: 'other', status: 'active' }])
    expect(existsSync(join(paths.osHome, 'library', 'base'))).toBe(false)
    expect(library.body('other')).toBe('Elsewhere.')
    expect(db.prepare("SELECT COUNT(*) AS n FROM learn_entries WHERE kind = 'rollback'").get()).toEqual({ n: 2 })
    expect(() => library.rollback(admitted, 'twice')).toThrow(/no live entry/)
  })
})


describe('the drift monitor', () => {
  it('a retention drop beyond one replay names the newest admission as the culprit; the night\'s digest line and the panel carry it', async () => {
    const { db, consolidate, digests, replay, library, advance } = setup()
    const { driftAlarms, retentionDue } = await import('../src/learner/drift.ts')
    for (const id of ['r1', 'r22', 'r333']) replay(id, 'web')
    const now = new Date(2026, 10, 24, 3, 0)
    expect(retentionDue(db, now, 10)).toEqual(['r1', 'r22', 'r333'])
    const run = (id: string, daysAgo: number, passed: boolean) => db.prepare('INSERT INTO replay_runs (run_id, replay_id, arm, seed, passed, started_at, ended_at) VALUES (?, ?, \'without\', 0, ?, ?, ?)')
      .run(`${id}-${daysAgo}`, id, passed ? 1 : 0, new Date(now.getTime() - daysAgo * 86_400_000).toISOString(), 'x')
    for (const id of ['r1', 'r22', 'r333']) run(id, 10, true)
    run('r1', 2, true)
    run('r22', 2, false)
    run('r333', 2, false)
    expect(retentionDue(db, now, 10)).toEqual([])
    library.write({ kind: 'admit', name: 'suspect', description: 'S.', scope: {}, body: 'Do the thing.', candidateId: null, evidence: {} })
    db.prepare("UPDATE learn_entries SET at = ?").run(new Date(now.getTime() - 5 * 86_400_000).toISOString())
    expect(driftAlarms(db, now)).toEqual([{ curve: 'retention', culprit: 'suspect', text: 'Retention dropped from 100% to 33% of older replays passing. Likely culprit: suspect; send /skill rollback suspect to undo it.' }])

    // A night ends with the alarm in its digest line and stored for the panel.
    consolidate.tick(new Date(2026, 10, 24, 2, 40))
    const night = consolidate.claim()!
    advance(14 * 24 + 1)
    expect(consolidate.done(night.runId, { replays: 3, stoppedBy: null })).toMatch(/Drift \(retention\): Retention dropped from 100% to 33%/)
    expect(digests.at(-1)).toMatch(/Likely culprit: suspect/)
    expect(JSON.parse(String(db.prepare("SELECT value FROM kernel_state WHERE key = 'drift_alarms'").get()!.value))).toHaveLength(1)
  })

  it('no alarm without two weeks of retention runs, or when the drop is one replay', async () => {
    const { db, replay } = setup()
    const { driftAlarms } = await import('../src/learner/drift.ts')
    replay('r1', 'web')
    replay('r22', 'web')
    const now = new Date(2026, 10, 24, 3, 0)
    const run = (id: string, daysAgo: number, passed: boolean) => db.prepare('INSERT INTO replay_runs (run_id, replay_id, arm, seed, passed, started_at, ended_at) VALUES (?, ?, \'without\', 0, ?, ?, ?)')
      .run(`${id}-${daysAgo}`, id, passed ? 1 : 0, new Date(now.getTime() - daysAgo * 86_400_000).toISOString(), 'x')
    run('r1', 2, false)
    expect(driftAlarms(db, now)).toEqual([])
    run('r1', 10, true)
    run('r22', 10, true)
    run('r22', 2, true)
    expect(driftAlarms(db, now)).toEqual([])
  })
})

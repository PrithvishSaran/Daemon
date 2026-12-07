import { type OutboxDraft, learningSettings } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { LearningModeAsk } from '../src/learner/mode-ask.ts'
import { Ledger } from '../src/ledger.ts'
import { PolicyChanges } from '../src/policy/changes.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { tempHome } from './helpers.ts'

function setup(thread: string | null = 'fake:owner') {
  const db = openWriter(tempHome().dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const policy = new PolicyStore(db, ledger)
  policy.ensureSeeded()
  let at = Date.parse('2026-11-11T12:00:00Z')
  const now = () => new Date(at)
  db.prepare("INSERT INTO threads (thread_id, platform, platform_chat_id, kind, created_at) VALUES ('fake:owner', 'fake', 'owner', 'dm', ?)").run(now().toISOString())
  const changes = new PolicyChanges({ db, ledger, store: policy, now })
  const sent: OutboxDraft[] = []
  const ask = new LearningModeAsk({
    db, ledger, policy, now, ownerThread: () => thread,
    send: (draft) => { sent.push(draft); return { itemId: `i${sent.length}` } },
    apply: input => changes.apply(input),
  })
  return { ask, policy, sent, advance: (hours: number) => { at += hours * 3_600_000 } }
}

describe('the learning-mode question', () => {
  it('is asked once, a day after the owner first chatted, with a button per mode', () => {
    const { ask, sent, advance } = setup()
    ask.tick()
    expect(sent).toHaveLength(0)
    advance(24)
    ask.tick()
    ask.tick()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.buttons!.map(b => b.id)).toEqual(['lm:low', 'lm:efficient', 'lm:high', 'lm:custom', 'lm:off'])
    expect(sent[0]!.text.split(/\s+/).length).toBeLessThanOrEqual(80)
  })

  it('waits for an owner chat and is not asked when learning is already on', () => {
    expect(setup(null).sent).toHaveLength(0)
    const { ask, policy, sent, advance } = setup()
    advance(25)
    const current = policy.current().policy
    policy.propose({ ...current, learner: { ...current.learner, enabled: true } }, 'test', 'on')
    ask.tick()
    expect(sent).toHaveLength(0)
  })

  it("the owner's press stores the mode as a new revision; anyone else's is ignored", () => {
    const { ask, policy } = setup()
    expect(ask.press('lm:efficient', 'known', 'sam')).toBe('ignored')
    expect(policy.current().policy.learner.enabled).toBe(false)
    expect(ask.press('lm:efficient', 'owner', 'eli')).toMatch(/Applied: settings are now at revision \d+[\s\S]*Efficient/)
    const { learner } = policy.current().policy
    expect(learner).toMatchObject({ enabled: true, mode: 'efficient' })
    expect(learningSettings(policy.current().policy)).toMatchObject({ capPct: 1.5, seeds: 3, strongestFirst: true })
    expect(ask.press('lm:efficient', 'owner', 'eli')).toMatch(/changes nothing/)
    expect(ask.press('lm:off', 'owner', 'eli')).toMatch(/Nightly learning is off/)
    expect(ask.press('lm:nope', 'owner', 'eli')).toBeNull()
    expect(ask.press('p:abc:apply', 'owner', 'eli')).toBeNull()
  })
})

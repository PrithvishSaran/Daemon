import { mkdirSync, writeFileSync } from 'node:fs'
import { GatewayPolicySchema, type InboundEvent } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { DeskRouter, sessionIdFor } from '../src/gateway/desk-router.ts'
import { Identity } from '../src/gateway/identity.ts'
import { Intake } from '../src/gateway/intake.ts'
import { TriggerGate } from '../src/gateway/triggers.ts'
import { Ledger } from '../src/ledger.ts'
import { tempHome } from './helpers.ts'

const POLICY = GatewayPolicySchema.parse({})
const MINUTE = 60_000

function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  let now = new Date('2026-11-07T10:00:00Z')
  const clock = () => now
  const ledger = new Ledger(db, clock)
  const identity = new Identity(db, ledger, clock)
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  identity.applyOwnerFile(paths.ownerFile)
  // Sam is a different Person: paired by the owner, so trusted.
  identity.observe({ platform: 'fake', platformUserId: 'sam', isBot: false })
  identity.pair(identity.issuePairingCode('fake:sam', 60, 3)!, 'fake:eli', 'Sam')
  const intake = new Intake({ db, identity, ledger, rawDir: paths.rawDir, now: clock })
  const gate = new TriggerGate(db, clock)
  const router = new DeskRouter(db, clock)
  let n = 0
  const message = (from = 'eli', conversation: InboundEvent['conversation'] = { platformChatId: from, kind: 'dm' }) => {
    const result = intake.accept({
      platform: 'fake', platformEventId: String(++n), account: { platformUserId: from, isBot: false },
      conversation, addressedToAgent: true, text: 'hi', quoted: [], raw: {},
    }, { floodPerMinute: 1000, listedBots: [] })
    if (result.status !== 'stored') throw new Error('not stored')
    gate.run(result.triggerId, { policy: POLICY.gate, policyRevision: 1, paused: false })
    return result.triggerId
  }
  return { router, message, advance: (ms: number) => { now = new Date(now.getTime() + ms) } }
}

describe('desk router (burst Desk)', () => {
  it('reuses the session within a burst and starts a fresh one after 30 idle minutes', () => {
    const { router, message, advance } = setup()
    const first = router.route(message(), POLICY.desk)
    expect(first).toMatchObject({ deskKey: 'fake:eli', rotation: 1, fresh: true })
    advance(29 * MINUTE)
    expect(router.route(message(), POLICY.desk)).toMatchObject({ sessionId: first.sessionId, fresh: false })
    advance(31 * MINUTE)
    const third = router.route(message(), POLICY.desk)
    expect(third).toMatchObject({ rotation: 2, fresh: true })
    expect(third.sessionId).not.toBe(first.sessionId)
  })

  it('rotates when the session holds maxMessages', () => {
    const { router, message } = setup()
    const sessions = Array.from({ length: POLICY.desk.maxMessages + 1 }, () => router.route(message(), POLICY.desk))
    expect(new Set(sessions.slice(0, POLICY.desk.maxMessages).map(r => r.sessionId)).size).toBe(1)
    expect(sessions.at(-1)).toMatchObject({ rotation: 2, fresh: true })
  })

  it('/new makes the next message start fresh; persistent mode never rotates on idle', () => {
    const { router, message, advance } = setup()
    const first = router.route(message(), POLICY.desk)
    router.requestRotation(message())
    expect(router.route(message(), POLICY.desk)).toMatchObject({ rotation: 2, fresh: true })
    advance(600 * MINUTE)
    const persistent = { ...POLICY.desk, mode: 'persistent' as const }
    expect(router.route(message(), persistent)).toMatchObject({ rotation: 2, fresh: false })
    expect(first.rotation).toBe(1)
  })

  it('routes a re-offered Trigger to the same session without counting it twice', () => {
    const { router, message } = setup()
    const t = message()
    const a = router.route(t, POLICY.desk)
    const b = router.route(t, POLICY.desk)
    expect(b).toEqual(a)
    expect(router.route(message(), POLICY.desk)).toMatchObject({ sessionId: a.sessionId, fresh: false })
  })

  it('in a shared channel each Person gets their own Desk', () => {
    const { router, message } = setup()
    const group = { platformChatId: 'g1', kind: 'group' as const }
    const eli = router.route(message('eli', group), POLICY.desk)
    const sam = router.route(message('sam', group), POLICY.desk)
    expect(eli.deskKey).toMatch(/^fake:g1~p_/)
    expect(sam.deskKey).not.toBe(eli.deskKey)
    expect(sam.sessionId).not.toBe(eli.sessionId)
  })

  it('session ids are safe file names and unique per Desk key', () => {
    expect(sessionIdFor('telegram:123', 1)).toMatch(/^desk-telegram_123-[0-9a-f]{8}-1$/)
    expect(sessionIdFor('telegram:123', 1)).not.toBe(sessionIdFor('telegram_123', 1))
  })
})

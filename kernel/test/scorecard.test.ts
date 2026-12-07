import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { Scorecard, isoWeek, rate } from '../src/scorecard.ts'
import { tempHome } from './helpers.ts'

function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  let at = new Date('2026-11-12T12:00:00Z').getTime()
  const now = () => new Date(at)
  const digests: string[] = []
  const scorecard = new Scorecard({ db, ledger, now, digest: text => digests.push(text) })
  db.exec(`
    INSERT INTO persons (person_id, class, display_name, created_at) VALUES ('p_o', 'owner', 'Eli', 'x');
    INSERT INTO threads (thread_id, platform, platform_chat_id, kind, created_at) VALUES ('fake:eli', 'fake', 'eli', 'dm', 'x');
  `)
  const delivered = (id: string, failedFirst: boolean) => {
    db.prepare(`INSERT INTO book_entries (entry_id, person_id, kind, what, quote, thread_id, origin, status, created_at) VALUES (?, 'p_o', 'agent-owes', 'w', 'q', 'fake:eli', 'ticket', 'open', 'x')`).run(`b-${id}`)
    db.prepare(`INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id, idempotency_key, max_rounds, created_at)
      VALUES (?, 'task', 't', 'person', 'p_o', 'fake:eli', 'p_o', 'next', ?, ?, 5, '2026-11-11T10:00:00.000Z')`).run(id, `b-${id}`, `k-${id}`)
    db.prepare("INSERT INTO checks (check_id, ticket_id, kind, after_leg, contract_rev, contract_sha256, opened_at, ended_at, result) VALUES (?, ?, 'verdict', 1, 1, 'h', 'x', 'y', ?)").run(`c1-${id}`, id, failedFirst ? 'fail' : 'pass')
    db.prepare("INSERT INTO ticket_events (ticket_id, kind, reason, actor, at) VALUES (?, 'delivered', NULL, 'k', '2026-11-11T10:30:00.000Z')").run(id)
  }
  return { db, scorecard, digests, delivered, advance: (days: number) => { at += days * 86_400_000 } }
}

describe('the scorecard', () => {
  it('with four delivered Tickets the first-pass number is counts only; rendering makes no model request', () => {
    const { db, scorecard, delivered } = setup()
    for (const [i, failed] of [false, false, true, false].entries()) delivered(`tk-${i}`, failed)
    const text = scorecard.render()
    expect(text).toContain('Work: 4 delivered (4 task); first pass 3 of 4; rework 0.')
    expect(text).toContain('Median request to result: 30 min')
    expect(db.prepare('SELECT COUNT(*) AS n FROM spend').get()!.n).toBe(0)
    expect(rate(7, 9)).toBe('7 of 9 (78%)')
  })

  it('stores each finished week once, with one weekly report; a quiet week is stored and not reported', () => {
    const { db, scorecard, digests, advance, delivered } = setup()
    advance(-7)
    scorecard.tick(true)
    expect(digests).toEqual([])
    advance(7)
    delivered('tk-1', false)
    advance(5)
    scorecard.tick(true)
    scorecard.tick(true)
    expect(db.prepare('SELECT week FROM scorecards ORDER BY week').all()).toEqual([{ week: isoWeek(new Date('2026-11-01T12:00:00Z')) }, { week: isoWeek(new Date('2026-11-15T12:00:00Z')) }])
    expect(digests).toHaveLength(1)
    expect(digests[0]).toMatch(/^Week W46 · daemon\nWork: 1 delivered \(1 task\); first pass 1 of 1\.\nIncidents: 0 opened, 0 closed\. Failing now: none\./)
  })
})

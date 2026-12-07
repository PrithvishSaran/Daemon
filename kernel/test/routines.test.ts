import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { compileRoutine } from '../src/routines/compile.ts'
import { type Timing, occurrencesBetween } from '../src/routines/timing.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
afterEach(async () => {
  for (const k of running.splice(0)) await k.stop()
})

async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function read<T>(paths: DaemonPaths, sql: string, ...params: Array<string | number>): T[] {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

const utc = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute))

describe('routine timing', () => {
  const between = (timing: Timing, from: Date, to: Date, limit = 1000) => occurrencesBetween(timing, from, to, from, limit).map(d => d.toISOString())

  it('cron in a zone: weekdays at 07:30 India time over a week', () => {
    const timing: Timing = { kind: 'cron', cron: { expression: '30 7 * * 1-5', time_zone: 'Asia/Kolkata' } }
    // Mon 9 Nov 2026 to Mon 16 Nov 2026 (UTC); 07:30 IST is 02:00 UTC.
    expect(between(timing, utc(9, 0), utc(16, 0))).toEqual([9, 10, 11, 12, 13].map(d => utc(d, 2).toISOString()))
  })

  it('a monthly cron is found however far away it is; the window end is inclusive', () => {
    const timing: Timing = { kind: 'cron', cron: { expression: '0 9 1 * *', time_zone: 'UTC' } }
    expect(between(timing, utc(9, 0), new Date(Date.UTC(2026, 11, 1, 9, 0)))).toEqual([new Date(Date.UTC(2026, 11, 1, 9, 0)).toISOString()])
    expect(between(timing, utc(9, 0), new Date(Date.UTC(2026, 11, 1, 8, 59)))).toEqual([])
  })

  it('daily, weekly, every (from its anchor, capped), at', () => {
    expect(between({ kind: 'daily', at: '18:00', time_zone: 'UTC' }, utc(9, 18), utc(11, 18))).toEqual([utc(10, 18), utc(11, 18)].map(d => d.toISOString()))
    expect(between({ kind: 'weekly', days: ['sat', 'sun'], at: '10:15', time_zone: 'UTC' }, utc(9, 0), utc(16, 0))).toEqual([utc(14, 10, 15), utc(15, 10, 15)].map(d => d.toISOString()))
    const anchor = utc(9, 0, 3)
    expect(occurrencesBetween({ kind: 'every', minutes: 30 }, utc(9, 0, 40), utc(9, 2), anchor, 10).map(d => d.toISOString()))
      .toEqual([utc(9, 1, 3), utc(9, 1, 33)].map(d => d.toISOString()))
    expect(occurrencesBetween({ kind: 'every', minutes: 5 }, utc(9, 0), utc(16, 0), utc(9, 0), 1000)).toHaveLength(1000)
    expect(between({ kind: 'at', at: '2026-11-10T08:00:00Z' }, utc(9, 0), utc(16, 0))).toEqual([utc(10, 8).toISOString()])
    expect(between({ kind: 'at', at: '2026-11-10T08:00:00Z' }, utc(10, 8), utc(16, 0))).toEqual([])
  })
})

describe('routine files', () => {
  const file = (front: string, body = 'Do the thing.') => `---\n${front}\n---\n${body}\n`

  it('compiles with defaults; the id must match the file name; bad timing is refused at compile time', () => {
    const compiled = compileRoutine('brief.md', file('id: brief\ntiming: { kind: daily, at: "07:30" }\nscope: Summarise my open Tickets for the day.'))
    expect(compiled.spec).toMatchObject({ id: 'brief', class: 'quick', enabled: true, deliverTo: { person: 'owner', severity: 'next' }, budget: {} })
    expect(compiled.instructions).toBe('Do the thing.')
    expect(() => compileRoutine('other.md', file('id: brief\ntiming: { kind: daily, at: "07:30" }\nscope: Summarise my open Tickets.'))).toThrow(/file name/)
    expect(() => compileRoutine('brief.md', file('id: brief\ntiming: { kind: cron, cron: { expression: "61 7 * * *" } }\nscope: Summarise my open Tickets.'))).toThrow(/cron field/)
    expect(() => compileRoutine('brief.md', file('id: brief\ntiming: { kind: daily, at: "07:30", time_zone: Mars/Olympus }\nscope: Summarise my open Tickets.'))).toThrow()
    expect(() => compileRoutine('brief.md', 'no front matter')).toThrow(/front matter/)
    // Schema problems read as one line per field, since the owner sees this text in chat.
    expect(() => compileRoutine('brief.md', file('id: brief\ntiming: { kind: daily, at: "25:00" }\nscope: x'))).toThrow(/^timing\.at: .+; scope: .+$/)
  })
})

/** Owner `eli` has a direct chat; the clock is fake and starts Mon 9 Nov 2026 00:00 UTC. */
async function boot(options: { ownerChat?: boolean } = {}) {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = utc(9, 0).getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 20, now: () => new Date(at) })
  running.push(kernel)
  if (options.ownerChat ?? true) {
    adapter.receive({ from: 'eli', text: 'hi' })
    await eventually(() => read(paths, 'SELECT 1 FROM envelopes').length === 1)
  }
  const dir = join(paths.osHome, 'routines')
  mkdirSync(dir, { recursive: true })
  const writeRoutine = (id: string, front: string) => writeFileSync(join(dir, `${id}.md`), `---\nid: ${id}\n${front}\n---\nKeep it short.\n`)
  const occurrences = () => read<{ occurrence_at: string, status: string, revision: number, ticket_id: string | null }>(paths,
    'SELECT occurrence_at, status, revision, ticket_id FROM routine_occurrences ORDER BY occurrence_at')
  const compiled = (id: string) => read<{ revision: number, enabled: number }>(paths, 'SELECT revision, enabled FROM routines WHERE routine_id = ?', id)[0]
  /** Moves the fake clock and waits for a whole kernel tick at the new time (listeners run synchronously). */
  const setClock = async (when: Date) => {
    at = when.getTime()
    await eventually(() => kernel.clock.lastTickAt?.getTime() === at)
  }
  return { paths, kernel, dir, writeRoutine, occurrences, compiled, setClock }
}

const DAILY = 'timing: { kind: daily, at: "07:30", time_zone: Asia/Kolkata }\ntitle: Morning brief\nscope: Read my calendar and open Tickets; write a short brief.'

describe('routines on the kernel clock', () => {
  it('routine week: a daily routine runs once a day for seven days, each a standing-order Ticket', async () => {
    const { paths, kernel, writeRoutine, occurrences, setClock } = await boot()
    writeRoutine('morning-brief', DAILY)
    await setClock(utc(9, 0, 1))
    for (let day = 9; day <= 15; day++) {
      await setClock(utc(day, 3))
      await eventually(() => occurrences().length === day - 8)
    }
    const rows = occurrences()
    expect(rows.map(r => [r.occurrence_at, r.status])).toEqual([9, 10, 11, 12, 13, 14, 15].map(d => [utc(d, 2).toISOString(), 'ran']))
    const tickets = read<{ requester_kind: string, requester_id: string, idempotency_key: string, class: string }>(paths,
      'SELECT requester_kind, requester_id, idempotency_key, class FROM tickets ORDER BY created_at')
    expect(tickets).toHaveLength(7)
    expect(tickets[0]).toEqual({ requester_kind: 'routine', requester_id: 'morning-brief', idempotency_key: `occurrence:morning-brief:${utc(9, 2).toISOString()}`, class: 'quick' })
    const view = kernel.gateway.tickets.view(rows[0]!.ticket_id!)
    expect(view).toMatchObject({ stage: 'queued', mandate: { strength: 'standing-order', policyRevision: 1 } })
    expect(read(paths, 'SELECT routine_id, routine_revision FROM mandates')).toEqual(Array(7).fill({ routine_id: 'morning-brief', routine_revision: 1 }))
    // No ack and no catch-up lines: nobody asked in chat and nothing was missed.
    expect(read(paths, "SELECT 1 FROM outbox_items WHERE purpose = 'digest' OR ticket_id IS NOT NULL")).toEqual([])
  })

  it('a sleep gap runs the newest occurrence once and names the missed ones in one catch-up line', async () => {
    const { paths, writeRoutine, occurrences, setClock } = await boot()
    writeRoutine('morning-brief', DAILY)
    await setClock(utc(9, 0, 1))
    await setClock(utc(12, 3))
    await eventually(() => occurrences().length === 4)
    expect(occurrences().map(r => r.status)).toEqual(['missed', 'missed', 'missed', 'ran'])
    // Later ticks change nothing: one run per occurrence id, one line per gap.
    await setClock(utc(12, 4))
    expect(read(paths, 'SELECT 1 FROM tickets')).toHaveLength(1)
    const lines = read<{ text: string, severity: string }>(paths, "SELECT text, severity FROM outbox_items WHERE purpose = 'digest'")
    expect(lines).toHaveLength(1)
    expect(lines[0]!.severity).toBe('next')
    expect(lines[0]!.text).toMatch(/^Missed while daemon was asleep or not running: Morning brief \(Mon 9 Nov, 07:30; Tue 10 Nov, 07:30; Wed 11 Nov, 07:30\)\. It ran once for the latest time instead\.$/)
  })

  it('kill switch: nothing runs while paused; the occurrences are missed and the line is held until resume', async () => {
    const { paths, kernel, writeRoutine, occurrences, setClock } = await boot()
    writeRoutine('morning-brief', DAILY)
    await setClock(utc(9, 0, 1))
    kernel.gateway.pause('test')
    await setClock(utc(9, 3))
    await eventually(() => occurrences().length === 1)
    expect(occurrences()[0]!.status).toBe('missed')
    expect(read(paths, 'SELECT 1 FROM tickets')).toEqual([])
    expect(read(paths, "SELECT state, text FROM outbox_items WHERE purpose = 'digest'")).toEqual([{ state: 'held', text: expect.stringMatching(/^Skipped while daemon was paused: Morning brief \(Mon 9 Nov, 07:30\)\.$/) }])
    kernel.gateway.resume('test')
    expect(read<{ state: string }>(paths, "SELECT state FROM outbox_items WHERE purpose = 'digest'")[0]!.state).not.toBe('held')
    await setClock(utc(10, 3))
    await eventually(() => occurrences().length === 2)
    expect(occurrences()[1]!.status).toBe('ran')
  })

  it('a broken file is disabled with exactly one alert; fixing it compiles a new revision', async () => {
    const { paths, dir, writeRoutine, occurrences, compiled, setClock } = await boot()
    writeRoutine('morning-brief', DAILY)
    await setClock(utc(9, 0, 1))
    expect(compiled('morning-brief')).toEqual({ revision: 1, enabled: 1 })
    writeFileSync(join(dir, 'morning-brief.md'), '---\nid: morning-brief\ntiming: { kind: daily, at: "25:00" }\nscope: x\n---\n')
    for (let hour = 1; hour <= 3; hour++) await setClock(utc(9, hour))
    expect(compiled('morning-brief')).toEqual({ revision: 1, enabled: 0 })
    expect(occurrences()).toEqual([])
    const alerts = read<{ text: string }>(paths, "SELECT text FROM outbox_items WHERE purpose = 'alert'")
    expect(alerts).toEqual([{ text: expect.stringMatching(/^The routine file morning-brief\.md was not loaded: /) }])
    writeRoutine('morning-brief', DAILY.replace('07:30', '08:00'))
    await setClock(utc(9, 4))
    expect(compiled('morning-brief')).toEqual({ revision: 2, enabled: 1 })
    // Re-enabled from now: the 07:30 that passed while it was broken is not owed.
    await setClock(utc(10, 3))
    await eventually(() => occurrences().length === 1)
    expect(occurrences()[0]).toMatchObject({ occurrence_at: utc(10, 2, 30).toISOString(), status: 'ran', revision: 2 })
  })

  it('a changed or removed routine revokes its parked Ticket on resume', async () => {
    const { kernel, dir, writeRoutine, occurrences, compiled, setClock } = await boot()
    writeRoutine('morning-brief', DAILY)
    await setClock(utc(9, 0, 1))
    await setClock(utc(9, 3))
    await eventually(() => occurrences().length === 1)
    const tickets = kernel.gateway.tickets
    const first = occurrences()[0]!.ticket_id!
    tickets.park(first, 'budget-pct', 'kernel')
    writeRoutine('morning-brief', DAILY.replace('short brief', 'shorter brief'))
    await setClock(utc(9, 4))
    expect(compiled('morning-brief')).toEqual({ revision: 2, enabled: 1 })
    expect(tickets.resume(first, 'person:owner')).toEqual({ revoked: 'the routine changed since this run was granted' })

    await setClock(utc(10, 3))
    await eventually(() => occurrences().length === 2)
    const second = occurrences()[1]!.ticket_id!
    tickets.park(second, 'budget-pct', 'kernel')
    rmSync(join(dir, 'morning-brief.md'))
    await setClock(utc(10, 4))
    expect(compiled('morning-brief')?.enabled).toBe(0)
    expect(tickets.resume(second, 'person:owner')).toEqual({ revoked: 'the routine was removed or disabled' })
  })

  it('a routine with a folder works on a copy of it, on the machine that holds it; a refused folder is skipped with one alert', async () => {
    const { paths, kernel, writeRoutine, occurrences, setClock } = await boot()
    const project = mkdtempSync(join(tmpdir(), 'daemon-routine-folder-'))
    onTestFinished(() => rmSync(project, { recursive: true, force: true }))
    kernel.gateway.policyChanges.apply({ patch: { tickets: { attachRoots: [project] } }, summary: 'test roots', actor: 'owner:test' })
    writeRoutine('morning-brief', `${DAILY}\nfolder: ${JSON.stringify(project)}`)
    writeRoutine('elsewhere', `${DAILY.replace('Morning brief', 'Elsewhere')}\nfolder: ${JSON.stringify(join(tmpdir(), 'not-offered-anywhere'))}`)
    await setClock(utc(9, 0, 1))
    await setClock(utc(9, 3))
    await eventually(() => occurrences().length === 2)
    const tickets = read<{ requester_id: string, attach_path: string, attach_mode: string, site_id: string | null }>(paths, 'SELECT requester_id, attach_path, attach_mode, site_id FROM tickets')
    expect(tickets).toEqual([{ requester_id: 'morning-brief', attach_path: expect.stringContaining('daemon-routine-folder-'), attach_mode: 'copy', site_id: expect.any(String) }])
    const skipped = read<{ routine_id: string, status: string, reason: string }>(paths, "SELECT routine_id, status, reason FROM routine_occurrences WHERE status = 'skipped'")
    expect(skipped).toEqual([{ routine_id: 'elsewhere', status: 'skipped', reason: expect.any(String) }])
    await eventually(() => read(paths, "SELECT 1 FROM outbox_items WHERE purpose = 'alert' AND text LIKE 'The routine elsewhere did not run%'").length === 1)
  })

  it('with no owner chat yet, occurrences are recorded as skipped, not run', async () => {
    const { paths, writeRoutine, occurrences, setClock } = await boot({ ownerChat: false })
    writeRoutine('morning-brief', DAILY)
    await setClock(utc(9, 0, 1))
    await setClock(utc(9, 3))
    await eventually(() => occurrences().length === 1)
    expect(occurrences()[0]!.status).toBe('skipped')
    expect(read(paths, 'SELECT 1 FROM tickets')).toEqual([])
  })
})

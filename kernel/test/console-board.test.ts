import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { KernelClient } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { timingText } from '../src/console/board.ts'
import { eventText } from '../src/console/runs.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
const clients: KernelClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const k of running.splice(0)) await k.stop()
})

async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (check(value)) return value
    if (Date.now() > deadline) throw new Error(`condition not met in time: ${JSON.stringify(value).slice(0, 400)}`)
    await new Promise(resolve => setTimeout(resolve, 30))
  }
}

async function boot() {
  const paths = tempHome()
  mkdirSync(join(paths.osHome, 'routines'), { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  writeFileSync(join(paths.osHome, 'routines', 'brief.md'), '---\nid: brief\ntitle: Morning brief\ntiming: { kind: daily, at: "07:30" }\nscope: Summarise my open Tickets for the day.\n---\nKeep it short.\n')
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 30 })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  clients.push(client)
  return { adapter, client }
}

describe('console.board: the app\'s Inbox, Automations and Activity', () => {
  it('a card with unpressed buttons is in the Inbox until the owner presses one', async () => {
    const { adapter, client } = await boot()
    adapter.receive({ from: 'eli', text: 'shorter answers' })
    const trigger = await eventually(() => client.call('triggers.claim', { max: 5 }), r => r.triggers.length > 0)
    const { changeId } = await client.call('policy.changePropose', { triggerId: trigger.triggers[0]!.triggerId, patch: { gateway: { wordCaps: { answer: 80 } } }, summary: 'Shorter answers' })
    const board = await eventually(() => client.call('console.board', {}), b => b.inbox.cards.length === 1)
    expect(board.inbox.cards[0]).toMatchObject({ threadId: expect.any(String), purpose: 'result', buttons: [{ id: `p:${changeId}:apply`, label: 'Apply' }, { id: `p:${changeId}:discard`, label: 'Discard' }] })
    expect(board.inbox.cards[0]!.text).toMatch(/^Settings change: Shorter answers/)

    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `p:${changeId}:discard` } })
    await eventually(() => client.call('console.board', {}), b => b.inbox.cards.length === 0)
  })

  it('lists routines with their schedule in words and switches one off and on; lists the built-in watches', async () => {
    const { client } = await boot()
    const board = await eventually(() => client.call('console.board', {}), b => b.automations.routines.length === 1 && b.automations.watches.length > 0)
    expect(board.automations.routines[0]).toEqual({ id: 'brief', title: 'Morning brief', state: 'on', timing: 'daily 07:30', last: null })
    expect(board.automations.watches.every(w => w.builtIn && w.on)).toBe(true)
    expect(board.automations.watches.map(w => w.id)).toContain('self-outbox')

    expect(await client.call('console.switch', { kind: 'routine', id: 'brief', on: false })).toEqual({ text: 'brief is off.' })
    expect((await client.call('console.board', {})).automations.routines[0]!.state).toBe('off')
    expect(await client.call('console.switch', { kind: 'routine', id: 'nope', on: true })).toEqual({ text: 'No routine nope. /routines lists them.' })
    expect(await client.call('console.switch', { kind: 'watch', id: 'self-outbox', on: false })).toEqual({ text: 'self-outbox is off.' })
    expect((await client.call('console.board', {})).automations.watches.find(w => w.id === 'self-outbox')!.on).toBe(false)
    expect((await client.call('console.board', {})).activity).toMatchObject({ tickets: [], usage: [], scorecard: expect.any(String) })
  })

  it('console.learning and console.runs: what daemon learned and what it is doing, from its own records', async () => {
    const { adapter, client } = await boot()
    adapter.receive({ from: 'eli', text: '', command: { name: 'remember', args: 'I prefer PowerShell for scripts' } })
    const learning = await eventually(() => client.call('console.learning', {}), l => l.memory.total === 1)
    expect(learning.memory.facts[0]).toMatchObject({ kind: 'pinned', text: expect.stringContaining('PowerShell') })
    expect(learning.nightly).toMatchObject({ enabled: false, mode: expect.any(String), lastRun: null, episodes: 0, skills: [] })
    expect(learning.short.rules).toEqual([])
    expect(learning.evolve).toMatchObject({ rounds: 0, lastRoundAt: null })

    adapter.receive({ from: 'eli', text: 'build me a page' })
    const trigger = await eventually(() => client.call('triggers.claim', { max: 5 }), r => r.triggers.some(t => t.text === 'build me a page'))
    const { ticketId } = await client.call('tickets.create', {
      triggerId: trigger.triggers.find(t => t.text === 'build me a page')!.triggerId, class: 'task', title: 'Build a page', scope: 'One HTML page.', criteria: [{ text: 'The page opens' }],
    })
    const runs = await eventually(() => client.call('console.runs', {}), r => r.live.some(t => t.ticketId === ticketId))
    expect(runs.live.find(t => t.ticketId === ticketId)).toMatchObject({ title: 'Build a page', stage: 'queued', leg: null, progress: [], files: false, site: expect.any(String) })
    expect(runs.events.map(e => e.text)).toEqual(expect.arrayContaining(['New work: "Build a page"', 'daemon started']))
  })

  it('says each kind of schedule in words', () => {
    expect(timingText({ kind: 'every', minutes: 15 })).toBe('every 15 min')
    expect(timingText({ kind: 'every', minutes: 120 })).toBe('every 2 h')
    expect(timingText({ kind: 'weekly', days: ['mon', 'wed'], at: '09:00', time_zone: 'Asia/Kolkata' })).toBe('mon, wed at 09:00 (Asia/Kolkata)')
    expect(timingText({ kind: 'on-watch' })).toBe('when a watch fires')
    expect(timingText({ kind: 'cron', cron: { expression: '0 9 * * 1-5' } })).toBe('cron 0 9 * * 1-5')
  })
})

describe('eventText: the Runs feed in words', () => {
  const none = new Map<string, string>()
  it('words the routine bookkeeping instead of showing the ledger kind', () => {
    expect(eventText('scorecard.week', '2026-W49', {}, none)).toBe('Wrote the weekly scorecard (2026-W49)')
    expect(eventText('backup.verified', 'b1', { result: 'ok' }, none)).toBe('Checked its latest backup (it opens cleanly)')
    expect(eventText('watch.failing', 'self-disk', { incidentId: 'i1', detail: '0.4 GB free' }, none)).toBe('A check started failing: 0.4 GB free')
    expect(eventText('site.created', 's_x', { name: 'machine', kind: 'machine' }, none)).toBe('Added the machine "machine"')
    expect(eventText('evolve.gate', null, { open: false, reason: 'Evolve is off' }, none)).toBe('Self-improvement held back (Evolve is off)')
  })
  it('falls back to the kind, with the subject, for a kind it has no words for', () => {
    expect(eventText('brain.sealed', 's1', {}, none)).toBe('brain.sealed · s1')
  })
})

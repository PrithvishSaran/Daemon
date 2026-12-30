import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { checkAttach } from '../src/tickets/attach.ts'
import { checkQuotes, renderAck } from '../src/tickets/criteria.ts'
import { deriveStage } from '../src/tickets/stage.ts'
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

describe('stage derivation', () => {
  const base = { events: [], reports: [], legRunning: false, openQuestion: false, checking: false, maxRestarts: 3 }

  it('queued, running, ready, and reopened by a resume after delivery', () => {
    expect(deriveStage(base).stage).toBe('queued')
    expect(deriveStage({ ...base, legRunning: true }).stage).toBe('running')
    const delivered = [{ seq: 1, kind: 'delivered', reason: null }]
    expect(deriveStage({ ...base, events: delivered }).stage).toBe('ready')
    expect(deriveStage({ ...base, events: [...delivered, { seq: 2, kind: 'resume', reason: null }] }).stage).toBe('queued')
  })

  it('stop wins over everything; park holds until a later resume', () => {
    expect(deriveStage({ ...base, legRunning: true, events: [{ seq: 1, kind: 'stop', reason: 'not needed' }] })).toEqual({ stage: 'stopped', reason: 'not needed' })
    const parked = [{ seq: 1, kind: 'park', reason: 'budget-pct' }]
    expect(deriveStage({ ...base, events: parked })).toEqual({ stage: 'parked', reason: 'budget-pct' })
    expect(deriveStage({ ...base, events: [...parked, { seq: 2, kind: 'resume', reason: null }] }).stage).toBe('queued')
  })

  it('three crashed legs in a row fail it, unless the owner resumed after them', () => {
    const crash = (afterEventSeq: number) => ({ status: 'crashed', summary: 'leg died', afterEventSeq })
    expect(deriveStage({ ...base, reports: [crash(0), crash(0)] }).stage).toBe('queued')
    expect(deriveStage({ ...base, reports: [crash(0), crash(0), crash(0)] })).toEqual({ stage: 'failed', reason: 'leg died' })
    expect(deriveStage({ ...base, events: [{ seq: 1, kind: 'resume', reason: null }], reports: [crash(0), crash(0), crash(0)] }).stage).toBe('queued')
  })

  it('an open question means waiting-person', () => {
    expect(deriveStage({ ...base, openQuestion: true }).stage).toBe('waiting-person')
  })
})

/** A throwaway owner folder outside the daemon home, removed after the test. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-owner-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return realpathSync.native(dir)
}

describe('attached folders', () => {
  it('only the owner attaches, only inside a Policy root, never over daemon\'s own folders; the view names the session folder', async () => {
    const { paths, kernel, send } = await boot()
    const root = scratch()
    const project = join(root, 'site')
    mkdirSync(project, { recursive: true })
    const client = await KernelClient.connectTo(paths)
    try {
      const create = async (from: string, folder: string, title: string) => {
        const request = await send(from, `Please fix the build in ${folder}.`)
        return client.call('tickets.create', { triggerId: request.trigger_id, class: 'task', title, scope: 'Fix the build and nothing else.', criteria: [{ text: 'The build passes' }], folder })
      }
      await expect(create('eli', project, 'Fix the site build')).rejects.toThrow(/attaching folders is off/)
      const { policy } = await client.call('policy.current', {})
      await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, attachRoots: [root, paths.dshHome] } }, author: 'test', reason: 'attach roots' })

      const { ticketId } = await create('eli', project, 'Fix the site build')
      const view = kernel.gateway.tickets.view(ticketId)
      expect(view.workspace).toEqual({ name: `2026-11-09-fix-the-site-build-${ticketId.replaceAll('-', '').slice(-6)}`, attached: project, mode: null, delivered: null })
      // No mode given: the Ticket waits and the owner gets one question with the two choices.
      expect(view.stage).toBe('waiting-person')
      const [ask] = read<{ buttons: string }>(paths, "SELECT buttons FROM outbox_items WHERE ticket_id = ? AND purpose = 'question'", ticketId)
      const buttons = JSON.parse(ask!.buttons) as Array<{ id: string }>
      const owner = read<{ person_id: string }>(paths, "SELECT person_id FROM persons WHERE class = 'owner'")[0]!.person_id
      expect(kernel.gateway.questions.pressButton(buttons[1]!.id, owner, 'fake:eli')).toBe('answered')
      expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'queued', workspace: { mode: 'copy' } })
      expect(read(paths, "SELECT data FROM ledger WHERE kind = 'ticket.folder-mode'")).toEqual([{ data: '{"mode":"copy"}' }])

      const said = await send('eli', `Work directly in ${project} and fix the lint.`)
      const { ticketId: direct } = await client.call('tickets.create', { triggerId: said.trigger_id, class: 'task', title: 'Fix the lint', scope: 'Fix the lint only.', criteria: [{ text: 'Lint passes' }], folder: project, folderMode: 'direct' })
      expect(kernel.gateway.tickets.view(direct)).toMatchObject({ stage: 'queued', workspace: { mode: 'direct' } })
      expect(read(paths, "SELECT 1 FROM outbox_items WHERE ticket_id = ? AND purpose = 'question'", direct)).toEqual([])
      const loose = await send('eli', 'Do the docs too.')
      await expect(client.call('tickets.create', { triggerId: loose.trigger_id, class: 'task', title: 'Docs', scope: 'Update the docs only.', criteria: [{ text: 'Docs updated' }], folderMode: 'direct' })).rejects.toMatchObject({ code: 'bad-folder' })
      expect(read(paths, "SELECT data FROM ledger WHERE kind = 'ticket.created' AND subject = ?", ticketId)[0]).toMatchObject({ data: expect.stringContaining('"folder"') })

      await expect(create('sam', project, 'Fix it for Sam')).rejects.toMatchObject({ code: 'not-allowed' })
      await expect(create('eli', join(root, 'missing'), 'Missing folder')).rejects.toMatchObject({ code: 'bad-folder' })
      await expect(create('eli', 'site', 'Relative folder')).rejects.toThrow(/not an absolute path/)
      // Inside an allowed root but over daemon's home (os.db, the hands world): refused.
      await expect(create('eli', paths.osHome, 'Daemon home')).rejects.toThrow(/overlaps daemon's own folder/)
    } finally {
      client.close()
    }
  })

  it('a link inside a root cannot reach outside it; a folder around one of daemon\'s own is refused too', () => {
    const root = scratch()
    const outside = scratch()
    const link = join(root, 'link')
    symlinkSync(outside, link, 'junction')
    expect(checkAttach(link, [root], [])).toEqual({ refused: expect.stringContaining('is not inside a Policy tickets.attachRoots root') })
    expect(checkAttach(root, [root], [])).toEqual({ path: root })
    const inner = join(root, 'daemon-home')
    mkdirSync(inner)
    expect(checkAttach(root, [root], [inner])).toEqual({ refused: expect.stringContaining('overlaps daemon\'s own folder') })
  })
})

describe('done criteria', () => {
  it('a quote must be the requester\'s own words (case and spacing aside)', () => {
    const texts = ['Can you compare the three  Postgres hosting options and keep it under a page?']
    expect(checkQuotes([{ text: 'Compares three options', quote: 'three postgres hosting options' }], texts))
      .toEqual({ ok: [{ text: 'Compares three options', quote: 'three postgres hosting options' }] })
    expect(checkQuotes([{ text: 'Cheapest wins', quote: 'pick the cheapest' }], texts)).toEqual({ missing: ['pick the cheapest'] })
  })

  it('renders quoted criteria with the words and the rest as (assumed)', () => {
    expect(renderAck('Compare Postgres hosts', [{ text: 'Three options compared', quote: 'three options' }, { text: 'Sources linked', quote: null }]))
      .toBe('On it: Compare Postgres hosts. Done when: Three options compared (you said "three options"); Sources linked (assumed).')
  })
})

/** Owner `eli` and trusted `sam`, a group chat `team`, and `kim`, a known member of that group. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = new Date(2026, 10, 9, 10, 0).getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50, now: () => new Date(at) })
  running.push(kernel)
  const advance = () => { at += 60_000 }

  adapter.receive({ from: 'sam', text: 'hi' })
  await eventually(() => read(paths, 'SELECT code FROM pairing_codes').length === 1)
  const code = read<{ code: string }>(paths, 'SELECT code FROM pairing_codes')[0]!.code
  expect(kernel.gateway.identity.pair(code, 'fake:eli', 'Sam').ok).toBe(true)
  advance()

  const send = async (from: string, text: string, opts: { group?: boolean, addressed?: boolean } = {}) => {
    const id = adapter.receive({ from, text, ...(opts.group ? { kind: 'group', chat: 'team', addressed: opts.addressed ?? false } : {}) })
    advance()
    await eventually(() => read(paths, 'SELECT 1 FROM envelopes WHERE platform_message_id = ?', `m-${id}`).length === 1)
    const [row] = read<{ trigger_id: string, gate_result: string, gate_row: number }>(paths, `
      SELECT t.trigger_id, t.gate_result, t.gate_row FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?
    `, `m-${id}`)
    return row!
  }
  return { paths, adapter, kernel, send, advance }
}

describe('Tickets in the kernel', () => {
  it('a request becomes a Ticket with an immutable Mandate, a Book entry and one ack rendering its criteria', async () => {
    const { paths, kernel, send } = await boot()
    const request = await send('eli', 'Please compare the three Postgres hosting options and keep it under a page.')
    expect(request.gate_result).toBe('explicit')

    const client = await KernelClient.connectTo(paths)
    try {
      const { ticketId } = await client.call('tickets.create', {
        triggerId: request.trigger_id, class: 'task', title: 'Compare Postgres hosts',
        scope: 'Research and compare three Postgres hosting options; write a one-page summary.',
        criteria: [{ text: 'Three options compared', quote: 'the three Postgres hosting options' }, { text: 'Under one page', quote: 'keep it under a page' }, { text: 'Prices cited' }],
      })
      const view = kernel.gateway.tickets.view(ticketId)
      expect(view).toMatchObject({ class: 'task', stage: 'queued', contractRev: 1, maxRounds: 8, minutes: 60, budgetPct: null, mandate: { strength: 'explicit', policyRevision: 1 } })
      expect(view.criteria.map(c => c.quote)).toEqual(['the three Postgres hosting options', 'keep it under a page', null])

      const [ack] = read<{ purpose: string, text: string, ticket_id: string }>(paths, 'SELECT purpose, text, ticket_id FROM outbox_items WHERE ticket_id = ?', ticketId)
      expect(ack).toEqual({ purpose: 'ack', ticket_id: ticketId, text: expect.stringContaining('Prices cited (assumed)') })
      expect(read(paths, "SELECT origin, ticket_id, status FROM book_entries WHERE origin = 'ticket'")).toEqual([{ origin: 'ticket', ticket_id: ticketId, status: 'open' }])

      // One Ticket per request; quotes are checked by code; Mandates cannot change.
      await expect(client.call('tickets.create', {
        triggerId: request.trigger_id, class: 'quick', title: 'Again', scope: 'The same request a second time.', criteria: [{ text: 'Anything' }],
      })).rejects.toMatchObject({ code: 'duplicate' })
      const other = await send('eli', 'Also find me a good cafe nearby.')
      await expect(client.call('tickets.create', {
        triggerId: other.trigger_id, class: 'quick', title: 'Cafe', scope: 'Find a cafe near the office.', criteria: [{ text: 'Open now', quote: 'open right now' }],
      })).rejects.toMatchObject({ code: 'bad-quote' })
      expect(() => kernel.gateway.tickets['db'].prepare("UPDATE mandates SET scope = 'anything'").run()).toThrow(/immutable/)
    } finally {
      client.close()
    }
  })

  it('a request about a local address becomes a Ticket: people read the port, the worker keeps the address', async () => {
    const { paths, kernel, send } = await boot()
    const request = await send('eli', 'Please open http://127.0.0.1:18199/ in the browser and read the heading.')
    const client = await KernelClient.connectTo(paths)
    try {
      const { ticketId } = await client.call('tickets.create', {
        triggerId: request.trigger_id, class: 'task', title: 'Read http://localhost:18199',
        scope: 'Open http://127.0.0.1:18199/ in the browser and report the heading.',
        criteria: [{ text: 'Heading read', quote: 'open http://127.0.0.1:18199/ in the browser' }],
      })
      const view = kernel.gateway.tickets.view(ticketId)
      expect(view.title).toBe('Read local-port-18199')
      expect(view.mandate.scope).toContain('http://127.0.0.1:18199/')
      expect(view.criteria[0]?.quote).toContain('http://127.0.0.1:18199/')
      const [ack] = read<{ text: string }>(paths, 'SELECT text FROM outbox_items WHERE ticket_id = ?', ticketId)
      expect(ack?.text).toContain('local-port-18199')
      expect(ack?.text).not.toContain('127.0.0.1')
    } finally {
      client.close()
    }
  })

  it('the Ticket ack still goes when the kernel already sent its restart ack (host down)', async () => {
    const { paths, kernel, send, advance } = await boot()
    const request = await send('eli', 'Please tidy the downloads folder.')
    advance()
    await eventually(() => read(paths, 'SELECT 1 FROM outbox_items WHERE idempotency_key = ?', `ack:${request.trigger_id}`).length === 1)
    const { ticketId } = kernel.gateway.tickets.createFromTrigger({
      triggerId: request.trigger_id, class: 'quick', title: 'Tidy downloads', scope: 'Sort the downloads folder into subfolders by type.', criteria: [{ text: 'Folder sorted' }],
    })
    expect(read(paths, "SELECT idempotency_key FROM outbox_items WHERE purpose = 'ack' ORDER BY seq").map(r => (r as { idempotency_key: string }).idempotency_key))
      .toEqual([`ack:${request.trigger_id}`, `ack:ticket:${ticketId}`])
  })

  it('a follow-up on a Thread with a live Ticket reaches its inbox without an Eval', async () => {
    const { paths, kernel, send } = await boot()
    kernel.gateway.identity.markKnown(kernel.gateway.identity.observe({ platform: 'fake', platformUserId: 'kim', displayName: 'kim', isBot: false }))
    const request = await send('eli', '@daemon please draft the release notes for v2', { group: true, addressed: true })
    expect(request).toMatchObject({ gate_result: 'explicit', gate_row: 2 })
    const { ticketId } = kernel.gateway.tickets.createFromTrigger({
      triggerId: request.trigger_id, class: 'task', title: 'Draft v2 release notes', scope: 'Draft release notes for v2 from the merged PRs.', criteria: [{ text: 'Notes drafted' }],
    })

    const followUp = await send('eli', 'mention the new export button too', { group: true })
    expect(followUp).toMatchObject({ gate_result: 'follow-up', gate_row: 4 })
    const fromKim = await send('kim', 'and the dark mode fix', { group: true })
    expect(fromKim).toMatchObject({ gate_result: 'follow-up', gate_row: 6 })
    const addressed = await send('eli', '@daemon how is it going?', { group: true, addressed: true })
    expect(addressed).toMatchObject({ gate_result: 'explicit', gate_row: 3 })

    const notes = kernel.gateway.tickets.unseen(ticketId)
    expect(notes.map(n => [n.actor.split(':')[0], n.text])).toEqual([['owner', 'mention the new export button too'], ['known', 'and the dark mode fix']])
    // No Eval, no host Trigger, no reply for a follow-up.
    expect(read(paths, 'SELECT 1 FROM triggers WHERE trigger_id IN (?, ?) AND claimed_at IS NOT NULL', followUp.trigger_id, fromKim.trigger_id)).toEqual([])
    expect(read(paths, 'SELECT 1 FROM outbox_items WHERE reply_to_envelope_id IN (SELECT envelope_id FROM triggers WHERE trigger_id IN (?, ?))', followUp.trigger_id, fromKim.trigger_id)).toEqual([])

    // Notes stay unseen until a handoff acknowledges them.
    expect(kernel.gateway.tickets.markSeen(ticketId, [notes[0]!.noteId])).toBe(1)
    expect(kernel.gateway.tickets.unseen(ticketId).map(n => n.text)).toEqual(['and the dark mode fix'])
  })

  it('stopping withdraws the Mandate: the Thread is free again and nothing more reaches the Ticket', async () => {
    const { paths, kernel, send } = await boot()
    const request = await send('eli', '@daemon summarise the incident thread', { group: true, addressed: true })
    const { ticketId } = kernel.gateway.tickets.createFromTrigger({
      triggerId: request.trigger_id, class: 'quick', title: 'Summarise the incident', scope: 'Summarise the incident discussion in this thread.', criteria: [{ text: 'Summary sent' }],
    })
    // The Ticket waits on a question to its requester (as a worker's question does).
    const owner = read<{ person_id: string }>(paths, "SELECT person_id FROM persons WHERE class = 'owner'")[0]!.person_id
    const { questionId } = kernel.gateway.questions.open({ triggerId: '', kind: 'question', text: 'Which thread?', options: [{ id: 'this', label: 'This one' }], allowText: true, timeoutSeconds: 3600, idempotencyKey: 'q1', threadId: kernel.gateway.tickets.view(ticketId).threadId }, owner)
    const writer = new DatabaseSync(paths.dbPath)
    writer.prepare('UPDATE questions SET ticket_id = ? WHERE question_id = ?').run(ticketId, questionId)
    writer.close()
    kernel.gateway.tickets.stop(ticketId, 'person:owner', 'no longer needed')
    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'stopped', reason: 'no longer needed' })
    // Its question closes with it, so the owner's next message is not taken as an answer.
    expect(read(paths, 'SELECT state FROM questions WHERE question_id = ?', questionId)).toEqual([{ state: 'cancelled' }])
    expect(read(paths, "SELECT status FROM book_entries WHERE origin = 'ticket'")).toEqual([{ status: 'closed' }])
    expect(await send('eli', 'ok thanks', { group: true })).toMatchObject({ gate_row: 5 })
    expect(() => kernel.gateway.tickets.note(ticketId, { actor: 'desk', text: 'one more thing' })).toThrow(/stopped/)
  })

  it('legs, reports, delivery and reopening; a requester who lost trust revokes the Ticket on resume', async () => {
    const { kernel, send } = await boot()
    const tickets = kernel.gateway.tickets
    const request = await send('sam', 'Can you check which of my repos still use Node 18?')
    const { ticketId } = tickets.createFromTrigger({
      triggerId: request.trigger_id, class: 'quick', title: 'Find Node 18 repos', scope: 'List repositories still on Node 18.', criteria: [{ text: 'List of repos' }],
    })
    const checkSummary = () => {
      const view = tickets.view(ticketId)
      expect(tickets.summaries(1)).toEqual([{
        ticketId, title: view.title, class: view.class, requester: view.requester, createdAt: view.createdAt,
        stage: view.stage, reason: view.reason, legs: view.legs, lastReport: view.lastReport,
      }])
    }
    checkSummary()
    const leg = tickets.startLeg(ticketId, `leg-${ticketId}-1`)
    checkSummary()
    expect(leg.number).toBe(1)
    expect(tickets.view(ticketId).stage).toBe('running')
    tickets.endLeg(leg.legId, { status: 'done', summary: 'Two repos on Node 18.', rounds: 1 })
    tickets.delivered(ticketId, 'relay')
    checkSummary()
    expect(tickets.view(ticketId)).toMatchObject({ stage: 'ready', legs: 1, lastReport: { status: 'done', summary: 'Two repos on Node 18.' } })
    expect(tickets.liveOnThread(tickets.view(ticketId).threadId)).toBeNull()

    const sam = kernel.gateway.identity.personOfTrigger(request.trigger_id)
    tickets.note(ticketId, { actor: `desk:${sam}`, text: 'also check Node 20', fromPersonId: sam })
    expect(tickets.view(ticketId).stage).toBe('queued')

    tickets.park(ticketId, 'budget-pct', 'budget')
    expect(tickets.view(ticketId).stage).toBe('parked')
    checkSummary()
    kernel.gateway.identity.block('fake:sam', 'owner')
    expect(tickets.resume(ticketId, 'owner')).toEqual({ revoked: 'the requester no longer has an account here' })
    expect(tickets.view(ticketId).stage).toBe('stopped')
    checkSummary()
  })

  it('only the requester, the recipient or the owner can see, message or stop a Ticket', async () => {
    const { paths, kernel, send } = await boot()
    const owners = await send('eli', 'Book a table for Friday please.')
    const { ticketId } = kernel.gateway.tickets.createFromTrigger({
      triggerId: owners.trigger_id, class: 'quick', title: 'Book a table', scope: 'Find and book a table for Friday evening.', criteria: [{ text: 'Booking confirmed' }],
    })
    const fromSam = await send('sam', 'What is eli working on?')
    const client = await KernelClient.connectTo(paths)
    try {
      await expect(client.call('tickets.status', { triggerId: fromSam.trigger_id, ticketId })).rejects.toMatchObject({ code: 'not-yours' })
      await expect(client.call('tickets.stop', { triggerId: fromSam.trigger_id, ticketId, reason: 'no' })).rejects.toMatchObject({ code: 'not-yours' })
      expect((await client.call('tickets.status', { triggerId: fromSam.trigger_id })).tickets).toEqual([])
      const mine = await client.call('tickets.status', { triggerId: owners.trigger_id })
      expect(mine.tickets.map(t => t.ticketId)).toEqual([ticketId])
      const { noteId } = await client.call('tickets.message', { triggerId: owners.trigger_id, ticketId, text: 'Somewhere quiet.' })
      expect(kernel.gateway.tickets.unseen(ticketId).map(n => n.noteId)).toEqual([noteId])
    } finally {
      client.close()
    }
  })
})

describe('standing answers', () => {
  it('after three identical folder answers the fourth question offers "Always"; after the press the next Ticket asks nothing; /standing remove brings the question back', async () => {
    const { paths, kernel, send, adapter } = await boot()
    const root = scratch()
    const project = join(root, 'site')
    mkdirSync(project, { recursive: true })
    const client = await KernelClient.connectTo(paths)
    try {
      const { policy } = await client.call('policy.current', {})
      await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, attachRoots: [root] } }, author: 'test', reason: 'attach roots' })
      const owner = read<{ person_id: string }>(paths, "SELECT person_id FROM persons WHERE class = 'owner'")[0]!.person_id
      const create = async (n: number) => {
        const request = await send('eli', `Fix thing ${n} in ${project}.`)
        return (await client.call('tickets.create', { triggerId: request.trigger_id, class: 'task', title: `Fix thing ${n}`, scope: 'Fix the reported thing only.', criteria: [{ text: 'The thing is fixed' }], folder: project })).ticketId
      }
      const buttons = (ticketId: string) => {
        const rows = read<{ buttons: string }>(paths, "SELECT buttons FROM outbox_items WHERE ticket_id = ? AND purpose = 'question'", ticketId)
        return rows.length === 0 ? [] : JSON.parse(rows[0]!.buttons) as Array<{ id: string, label: string }>
      }
      for (let n = 1; n <= 3; n++) {
        const id = await create(n)
        expect(buttons(id).map(b => b.label)).toEqual(['Work in it directly', 'Work on a copy'])
        expect(kernel.gateway.questions.pressButton(buttons(id)[1]!.id, owner, 'fake:eli')).toBe('answered')
      }
      const fourth = await create(4)
      const always = buttons(fourth)[2]!
      expect(always.label).toBe('Always on a copy for site')
      expect(kernel.gateway.questions.pressButton(always.id, owner, 'fake:eli')).toBe('answered')
      expect(kernel.gateway.tickets.view(fourth).workspace.mode).toBe('copy')
      expect((await client.call('policy.current', {})).policy.sites.list.site).toEqual({ folderMode: 'copy' })

      const fifth = await create(5)
      expect(buttons(fifth)).toEqual([])
      expect(kernel.gateway.tickets.view(fifth)).toMatchObject({ stage: 'queued', workspace: { mode: 'copy' } })
      expect(read(paths, "SELECT 1 FROM ledger WHERE kind = 'standing.used'")).toHaveLength(1)

      const before = adapter.sent.length
      adapter.receive({ from: 'eli', text: '/standing remove 1', command: { name: 'standing', args: 'remove 1' } })
      await eventually(() => adapter.sent.length > before && adapter.sent.some(m => m.text.startsWith('Removed:')))
      expect(buttons(await create(6)).length).toBeGreaterThan(0)
    } finally {
      client.close()
    }
  })
})

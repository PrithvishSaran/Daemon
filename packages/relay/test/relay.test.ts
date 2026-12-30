import { describe, expect, it } from 'vitest'
import { boot, cleanups, until } from './harness.ts'

describe('relay first slice', () => {
  it('a note reaches the next leg\'s ritual; the leg finishes; one result; metered to the Ticket', async () => {
    const { kernel, client, relay, request, read, stage } = await boot()
    const { ticketId, triggerId } = await request('Draft the v2 release notes')
    await client.call('tickets.message', { triggerId, ticketId, text: 'mention the export button' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready')

    const [result] = read<{ text: string, purpose: string }>("SELECT text, purpose FROM outbox_items WHERE ticket_id = ? AND purpose = 'result'", ticketId)
    expect(result!.text).toMatch(/^Done: Draft the v2 release notes\. Finished\. Notes taken into account: mention the export button\. Ritual had the notes: true\./)
    expect(kernel.gateway.tickets.unseen(ticketId)).toEqual([])
    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ legs: 1, lastReport: { status: 'done' } })
    expect(read("SELECT status FROM book_entries WHERE origin = 'ticket'")).toEqual([{ status: 'closed' }])
    expect(kernel.budget.ticketSpent(ticketId)).toMatchObject({ requests: 1, input: 20_000, output: 400 })
    expect(read('SELECT revoked_at IS NOT NULL AS revoked FROM leg_bearers')).toEqual([{ revoked: 1 }])
  })

  it('sends the configured worker route through ACP and meters that model', async () => {
    const { client, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    policy.routes.roles.worker = 'demanding'
    await client.call('policy.propose', { policy, author: 'test', reason: 'exercise worker route' })
    const { ticketId } = await request('Draft release notes')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready')
    expect(read('SELECT model FROM spend WHERE ticket_id = ?', ticketId)).toEqual([{ model: policy.routes.demanding.model }])
  })

  it('names unreadable sources in the result instead of reporting a quiet day', async () => {
    const { relay, request, read, stage } = await boot()
    const { ticketId } = await request('Write the morning brief [unreadable]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready')
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'result'")[0]!.text).toMatch(/Could not read: calendar\.$/)
  })

  it('a blocked leg parks the Ticket and forwards its one question unchanged', async () => {
    const { kernel, relay, request, read, stage } = await boot()
    const { ticketId } = await request('Draft the notes [block]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'waiting-person')
    expect(kernel.gateway.tickets.view(ticketId).reason).toBe('waiting-person')
    expect(read("SELECT text FROM outbox_items WHERE purpose = 'question'")).toEqual([{ text: 'Which branch should the notes cover, main or release-2?' }])
  })

  it('three crashed legs in a row fail the Ticket with one alert; a leg without a handoff counts as crashed', async () => {
    const { kernel, relay, request, read, stage } = await boot()
    const { ticketId } = await request('Tidy the repo [crash]')
    const silent = await request('Tidy the docs [silent]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'failed' && stage(silent.ticketId) === 'failed', 30_000)
    expect(kernel.gateway.tickets.view(ticketId).legs).toBe(3)
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'alert' AND ticket_id IS NULL").map(a => a.text).filter(t => t.includes('Tidy the repo'))).toHaveLength(1)
    expect(kernel.gateway.tickets.view(silent.ticketId).lastReport?.summary).toBe('the leg ended without a handoff')
  })

  it('stopping a running Ticket cancels its leg; with upgrades off, a task that keeps saying continue parks at its round cap', async () => {
    const { client, kernel, relay, request, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, upgradeTasks: false } }, author: 'test', reason: 'no upgrades' })
    const { ticketId, triggerId } = await request('Watch the build [sleep]')
    const rounds = await request('Iterate [rounds]', { class: 'task' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'running')
    await client.call('tickets.stop', { triggerId, ticketId, reason: 'not needed' })
    await until(() => kernel.gateway.tickets.view(ticketId).lastReport?.status === 'stopped')
    await until(() => stage(rounds.ticketId) === 'parked')
    expect(kernel.gateway.tickets.view(rounds.ticketId)).toMatchObject({ reason: 'rounds', lastReport: { status: 'continue', summary: 'Still going.' } })
    // The kernel parks the Ticket inside the leg's last RPC; the relay forgets the leg just after.
    await until(() => relay.active.length === 0)
  })

  it('a leg refused by the budget ends at once and the Ticket parks', async () => {
    const { kernel, relay, request } = await boot()
    const { ticketId } = await request('Refactor everything', { budgetPct: 0.001 })
    await relay.start()
    cleanups.push(() => relay.stop())
    // Admission parks the Ticket inside the refused request; the leg's report follows.
    await until(() => kernel.gateway.tickets.view(ticketId).lastReport !== null)
    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'parked', reason: 'budget-pct', lastReport: { status: 'budget' } })
    expect(kernel.budget.ticketSpent(ticketId).requests).toBe(0)
  })

  it('a silent leg is stalled, cancelled and restarted; three stalls fail it with one alert; a long tool call is not a stall', async () => {
    const { client, kernel, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, stallSeconds: 2 } }, author: 'test', reason: 'short stall limit' })
    const silent = await request('Watch quietly [sleep]')
    const busy = await request('Run the long suite [longtool]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(busy.ticketId) === 'ready', 30_000)
    expect(kernel.gateway.tickets.view(busy.ticketId)).toMatchObject({ legs: 1, lastReport: { status: 'done' } })

    await until(() => stage(silent.ticketId) === 'failed', 60_000)
    const reports = read<{ status: string, summary: string }>('SELECT status, summary FROM leg_reports WHERE ticket_id = ? ORDER BY rowid', silent.ticketId)
    expect(reports.map(r => r.status)).toEqual(['stalled', 'stalled', 'stalled'])
    expect(reports[0]!.summary).toBe('the watchdog stopped a silent leg: no activity for 2 s and nothing in flight')
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'alert'").map(a => a.text)).toEqual([expect.stringMatching(/^"Watch quietly \[sleep\]" failed: 3 attempts in a row crashed\. Last error: no activity for 2 s/)])
  }, 90_000)

  it('context keeper: with upgrades off, a task session that compacted twice is not re-prompted; the next leg starts fresh with the flush', async () => {
    const { client, kernel, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, upgradeTasks: false } }, author: 'test', reason: 'no upgrades' })
    const { ticketId } = await request('Write the long list [compact]', { class: 'task' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready', 30_000)
    const reports = read<{ status: string, rounds: number }>('SELECT status, rounds FROM leg_reports WHERE ticket_id = ? ORDER BY rowid', ticketId)
    expect(reports).toEqual([{ status: 'continue', rounds: 1 }, { status: 'done', rounds: 1 }])
    expect(kernel.baton.read(ticketId).memoryFlush).toBe('Saved before compaction: half the list is written.')
  }, 60_000)
})


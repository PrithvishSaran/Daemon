import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, withReadOnly } from '@daemon/core'
import { startKernel } from '@daemon/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { replyTool } from '../src/reply-tool.ts'
import { ticketTools } from '../src/ticket-tools.ts'
import { deskUsageListener } from '../src/usage.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-desk-tickets-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const paths = resolvePaths({ DAEMON_HOME: dir })
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  cleanups.push(() => kernel.stop())
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  const query = <T>(sql: string): T[] => withReadOnly(paths.dbPath, db => db.prepare(sql).all() as T[])
  adapter.receive({ from: 'eli', text: 'Can you upgrade the parser to the new grammar? Keep the old tests passing.' })
  await eventually(() => query("SELECT 1 FROM triggers WHERE gate_result = 'explicit'").length === 1)
  const row = query<{ trigger_id: string, envelope_id: string, thread_id: string }>('SELECT trigger_id, envelope_id, thread_id FROM triggers')[0]!
  const current = { triggerId: row.trigger_id, envelopeId: row.envelope_id, threadId: row.thread_id }
  return { kernel, client, query, current }
}

describe('Desk Ticket tools', () => {
  it('ticket_create acks the request with its criteria, and that ack is the whole reply', async () => {
    const { client, query, current } = await boot()
    const answered = new Set<string>()
    const tools = Object.fromEntries(ticketTools(client, () => current, id => answered.add(id)).map(t => [t.name, t]))
    const reply = replyTool(client, () => current, id => answered.has(id))
    const exec = { callId: 'c1', signal: new AbortController().signal }

    const created = await tools.ticket_create!.execute({
      class: 'task', title: 'Upgrade the parser grammar', scope: 'Port the parser to the new grammar; do not change public APIs.',
      criteria: [{ text: 'Old tests pass', quote: 'Keep the old tests passing' }, { text: 'New grammar parses the examples' }],
    }, exec) as { ticketId: string }
    expect(query<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'ack'")).toEqual([{
      text: 'On it: Upgrade the parser grammar. Done when: Old tests pass (you said "Keep the old tests passing"); New grammar parses the examples (assumed).',
    }])
    await expect(reply.execute({ purpose: 'answer', text: 'Will do!' }, exec)).rejects.toThrow(/already answered/)

    const status = await tools.ticket_status!.execute({}, exec) as { tickets: Array<{ ticketId: string, stage: string }> }
    expect(status.tickets).toEqual([expect.objectContaining({ ticketId: created.ticketId, stage: 'queued' })])
    await tools.ticket_message!.execute({ ticketId: created.ticketId, text: 'Also update the README.' }, exec)
    await tools.ticket_stop!.execute({ ticketId: created.ticketId, reason: 'changed my mind' }, exec)
    expect((await tools.ticket_status!.execute({ ticketId: created.ticketId }, exec) as { tickets: Array<{ stage: string }> }).tickets[0]!.stage).toBe('stopped')
  })

  it('a refused quote comes back as a tool error naming it, so the Desk can fix and retry', async () => {
    const { client, current } = await boot()
    const [create] = ticketTools(client, () => current, () => {})
    await expect(create!.execute({ class: 'quick', title: 'Upgrade', scope: 'Upgrade the parser grammar.', criteria: [{ text: 'Fast', quote: 'make it fast' }] }, { signal: new AbortController().signal } as never))
      .rejects.toThrow(/"make it fast"/)
  })

  it('meters each settled Desk message, input counted as uncached + cached', async () => {
    const { kernel, client } = await boot()
    const listen = deskUsageListener(client)
    listen({ id: 'desk-fake_raj-1' }, { type: 'assistant/message', seq: 7, data: { usage: { inputTokens: 2000, cacheReadTokens: 9000, outputTokens: 300 }, message: { source: { model: 'gpt-6.1-terra' } } } })
    listen({ id: 'desk-fake_raj-1' }, { type: 'assistant/message', seq: 7, data: { usage: { inputTokens: 2000, cacheReadTokens: 9000, outputTokens: 300 }, message: { source: { model: 'gpt-6.1-terra' } } } })
    listen({ id: 'evolve-run-1' }, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 1, outputTokens: 1 }, message: { source: { model: 'gpt-6.1-terra' } } } })
    listen({ id: 'desk-fake_raj-1' }, { type: 'tool/call', seq: 8, data: {} })
    await eventually(() => kernel.budget.daySpent().byRole.learner !== undefined)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(kernel.budget.daySpent().byRole).toEqual({ desk: { pct: 0, input: 11_000, cached: 9000, output: 300 }, learner: { pct: 0, input: 1, cached: 0, output: 1 } })
  })
})

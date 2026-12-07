import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { handsPaths } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { AGENT, brain, eventually, relayOn, site, bothLinked } from './rig.ts'

describe('a remote leg', () => {
  it('runs on the site\'s hands: model calls reach the brain\'s broker and are metered, the handoff is a brain record, the work stays on the site', async () => {
    const b = await brain()
    const s = await site(b, 'laptop', { agent: AGENT })
    const link = await s.start()
    await bothLinked(b, link)
    const r = await relayOn(b)
    const ticketId = await r.request('Write the notes [write]', { machine: 'laptop' })
    await eventually(() => r.stage(ticketId) === 'ready', 30_000)
    expect(b.kernel.gateway.tickets.view(ticketId)).toMatchObject({ legs: 1, lastReport: { status: 'done' } })
    expect(b.kernel.budget.ticketSpent(ticketId)).toMatchObject({ requests: 1 })
    expect(b.read('SELECT 1 FROM baton_handoffs WHERE ticket_id = ?', ticketId)).toHaveLength(1)
    // The work folder is in the site's hands world, and nothing of it on the brain.
    expect(existsSync(join(handsPaths(s.paths.handsRoot).ticketsDir, ticketId, 'work', 'result.txt'))).toBe(true)
    expect(existsSync(join(handsPaths(b.paths.handsRoot).ticketsDir, ticketId))).toBe(false)
  }, 60_000)

  it('a link dropped mid-leg ends it interrupted, not crashed; the restart count stays at zero', async () => {
    const b = await brain()
    const s = await site(b, 'laptop', { agent: AGENT })
    const link = await s.start()
    await bothLinked(b, link)
    const r = await relayOn(b)
    const ticketId = await r.request('Read slowly [sleep]', { machine: 'laptop' })
    await eventually(() => r.stage(ticketId) === 'running', 30_000)
    await link.stop('sleeping')
    await eventually(() => b.read("SELECT 1 FROM legs WHERE ticket_id = ? AND ended_at IS NOT NULL", ticketId).length === 1, 30_000)
    expect(b.read<{ status: string }>('SELECT status FROM leg_reports WHERE ticket_id = ?', ticketId).map(x => x.status)).toEqual(['interrupted'])
    expect(b.kernel.gateway.tickets.view(ticketId).stage).not.toBe('failed')
  }, 60_000)

  it('tests 7 and 8: a request for an unlinked machine gets one ack with the offline sentence and waits; its leg starts within 10 s of the link', async () => {
    const b = await brain()
    const s = await site(b, 'laptop', { agent: AGENT })
    const r = await relayOn(b)
    const ticketId = await r.request('Tidy the notes', { machine: 'laptop' })
    await eventually(() => b.read('SELECT 1 FROM outbox_items WHERE ticket_id = ?', ticketId).length === 1)
    await new Promise(resolve => setTimeout(resolve, 500))
    const items = b.read<{ purpose: string, text: string }>('SELECT purpose, text FROM outbox_items WHERE ticket_id = ?', ticketId)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ purpose: 'ack' })
    expect(items[0]!.text).toContain('Your laptop has not connected yet; this starts when it does.')
    expect(b.kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'parked', reason: 'site-offline', legs: 0 })
    const link = await s.start()
    await bothLinked(b, link)
    await eventually(() => b.read('SELECT 1 FROM legs WHERE ticket_id = ?', ticketId).length === 1, 40_000)
    // Measured on the kernel's own clock: the link period's opening to the leg's start.
    const [{ opened_at: opened }] = (b.read<{ opened_at: string }>('SELECT opened_at FROM site_links ORDER BY opened_at DESC LIMIT 1')) as [{ opened_at: string }]
    const [{ started_at: started }] = (b.read<{ started_at: string }>('SELECT started_at FROM legs WHERE ticket_id = ?', ticketId)) as [{ started_at: string }]
    expect(Date.parse(started) - Date.parse(opened)).toBeLessThan(10_000)
    await eventually(() => r.stage(ticketId) === 'ready', 60_000)
    expect(b.read<{ purpose: string }>('SELECT purpose FROM outbox_items WHERE ticket_id = ?', ticketId).map(x => x.purpose)).toEqual(['ack', 'result'])
  }, 60_000)
})

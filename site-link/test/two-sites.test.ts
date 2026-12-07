import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { handsPaths } from '@daemon/contract'
import { HandsClient } from '@daemon/core'
import { describe, expect, it } from 'vitest'
import { AGENT, bothLinked, brain, eventually, relayOn, site } from './rig.ts'

/**
 * Two laptops joined to one brain (one brain, many machines): each is its own site with
 * its own key and link, both linked at once. Work runs on the machine it names and nowhere else, and
 * one laptop going to sleep does not hold up the other.
 */

const ticketDir = (root: string, ticketId: string) => join(handsPaths(root).ticketsDir, ticketId, 'work', 'result.txt')

describe('two sites on one brain', () => {
  it('both link at once with their own keys, and /sites lists both', async () => {
    const b = await brain()
    const a = await site(b, 'laptop-a')
    const c = await site(b, 'laptop-b')
    const linkA = await a.start()
    const linkB = await c.start()
    await bothLinked(b, linkA, 'laptop-a')
    await bothLinked(b, linkB, 'laptop-b')
    expect(b.read<{ n: number }>('SELECT COUNT(*) AS n FROM site_links WHERE closed_at IS NULL')[0]!.n).toBe(2)
    const keys = b.read<{ name: string, fingerprint: string }>('SELECT s.name, k.fingerprint FROM site_keys k JOIN sites s ON s.site_id = k.site_id WHERE k.revoked_at IS NULL ORDER BY s.name')
    expect(keys.map(k => k.name)).toEqual(['laptop-a', 'laptop-b'])
    expect(keys[0]!.fingerprint).not.toBe(keys[1]!.fingerprint)
    const sites = await b.command('sites', '')
    expect(sites).toMatch(/laptop-a[^\n]*linked/)
    expect(sites).toMatch(/laptop-b[^\n]*linked/)
  }, 60_000)

  it('each Ticket runs on the machine it names, and only there', async () => {
    const b = await brain()
    const a = await site(b, 'laptop-a', { agent: AGENT })
    const c = await site(b, 'laptop-b', { agent: AGENT })
    const linkA = await a.start()
    const linkB = await c.start()
    await bothLinked(b, linkA, 'laptop-a')
    await bothLinked(b, linkB, 'laptop-b')
    const r = await relayOn(b)
    const onA = await r.request('Write the notes on A [write]', { machine: 'laptop-a' })
    const onB = await r.request('Write the notes on B [write]', { machine: 'laptop-b' })
    await eventually(() => r.stage(onA) === 'ready' && r.stage(onB) === 'ready', 45_000)
    expect(existsSync(ticketDir(a.paths.handsRoot, onA))).toBe(true)
    expect(existsSync(ticketDir(c.paths.handsRoot, onB))).toBe(true)
    expect(existsSync(ticketDir(a.paths.handsRoot, onB))).toBe(false)
    expect(existsSync(ticketDir(c.paths.handsRoot, onA))).toBe(false)
    expect(existsSync(join(handsPaths(b.paths.handsRoot).ticketsDir, onA))).toBe(false)
    expect(b.kernel.budget.ticketSpent(onA)).toMatchObject({ requests: 1 })
    expect(b.kernel.budget.ticketSpent(onB)).toMatchObject({ requests: 1 })
  }, 90_000)

  it('both laptops run a worker session at the same time, each in its own hands world', async () => {
    const b = await brain()
    const a = await site(b, 'laptop-a', { agent: AGENT })
    const c = await site(b, 'laptop-b', { agent: AGENT })
    const linkA = await a.start()
    const linkB = await c.start()
    await bothLinked(b, linkA, 'laptop-a')
    await bothLinked(b, linkB, 'laptop-b')
    const r = await relayOn(b)
    const onA = await r.request('Read slowly on A [sleep]', { machine: 'laptop-a' })
    const onB = await r.request('Read slowly on B [sleep]', { machine: 'laptop-b' })
    await eventually(() => r.stage(onA) === 'running' && r.stage(onB) === 'running', 45_000)
    const sessions = b.read<{ ticket_id: string, session_id: string }>('SELECT ticket_id, session_id FROM legs WHERE ended_at IS NULL ORDER BY ticket_id')
    expect(sessions.map(l => l.ticket_id).toSorted()).toEqual([onA, onB].toSorted())
    expect(new Set(sessions.map(l => l.session_id)).size).toBe(2)
    // Each laptop's own hands daemon holds exactly its own Ticket's child, live. The leg row is written
    // before the spawn reaches the site, so wait for both children first.
    const childrenOn = async (s: typeof a) => {
      const hands = await HandsClient.connect({ pipeName: s.hands.pipeName, keyFile: s.hands.keyFile })
      try {
        return (await hands.list()).map(child => child.ticketId)
      } finally {
        hands.close()
      }
    }
    await eventually(async () => (await childrenOn(a)).length > 0 && (await childrenOn(c)).length > 0, 15_000)
    expect(await childrenOn(a)).toEqual([onA])
    expect(await childrenOn(c)).toEqual([onB])
  }, 90_000)

  it('one laptop asleep: its Ticket waits as site-offline while the other laptop\'s runs; it starts when its laptop is back', async () => {
    const b = await brain()
    const a = await site(b, 'laptop-a', { agent: AGENT })
    const c = await site(b, 'laptop-b', { agent: AGENT })
    let linkA = await a.start()
    const linkB = await c.start()
    await bothLinked(b, linkA, 'laptop-a')
    await bothLinked(b, linkB, 'laptop-b')
    await linkA.stop('sleeping')
    await eventually(() => b.read("SELECT 1 FROM site_links l JOIN sites s ON s.site_id = l.site_id WHERE s.name = 'laptop-a' AND l.closed_at IS NULL").length === 0)
    const r = await relayOn(b)
    const onA = await r.request('Write the notes on A [write]', { machine: 'laptop-a' })
    const onB = await r.request('Write the notes on B [write]', { machine: 'laptop-b' })
    await eventually(() => r.stage(onB) === 'ready', 45_000)
    expect(b.kernel.gateway.tickets.view(onA)).toMatchObject({ stage: 'parked', reason: 'site-offline', legs: 0 })
    const ack = b.read<{ text: string }>("SELECT text FROM outbox_items WHERE ticket_id = ? AND purpose = 'ack'", onA)
    expect(ack[0]!.text).toContain('laptop-a is asleep')
    expect(linkB.linked).toBe(true)
    linkA = await a.start()
    await bothLinked(b, linkA, 'laptop-a')
    await eventually(() => r.stage(onA) === 'ready', 45_000)
    expect(existsSync(ticketDir(a.paths.handsRoot, onA))).toBe(true)
  }, 120_000)

  it('revoking one laptop leaves the other linked', async () => {
    const b = await brain()
    const a = await site(b, 'laptop-a')
    const c = await site(b, 'laptop-b')
    const linkA = await a.start()
    const linkB = await c.start()
    await bothLinked(b, linkA, 'laptop-a')
    await bothLinked(b, linkB, 'laptop-b')
    await b.command('site', 'revoke laptop-a')
    await eventually(() => !linkA.linked)
    await new Promise(resolve => setTimeout(resolve, 1000))
    expect(linkB.linked).toBe(true)
    expect(b.read("SELECT 1 FROM site_links l JOIN sites s ON s.site_id = l.site_id WHERE s.name = 'laptop-b' AND l.closed_at IS NULL")).toHaveLength(1)
  }, 60_000)
})

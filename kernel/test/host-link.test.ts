import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import { DEFAULT_POLICY } from '../src/policy/defaults.ts'
import { type HostTrigger, KernelClient, TriggerFeed } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

/** A kernel whose host timings are short enough to test: lease 1 s, host silent after 1 s, ack after 1 s. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel: RunningKernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  cleanups.push(() => kernel.stop())
  const client = await KernelClient.connectTo(paths)
  cleanups.unshift(() => client.close())
  const gateway = { ...DEFAULT_POLICY.gateway, host: { claimLeaseSeconds: 1, silentAfterSeconds: 1, restartAckAfterSeconds: 1, restartEtaMinutes: 3 } }
  await client.call('policy.propose', { policy: { ...DEFAULT_POLICY, gateway }, author: 'test', reason: 'short host timings' })
  return { adapter, client }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('host link', () => {
  it('the host claims explicit Triggers in order, and a delivered one is never offered again', async () => {
    const { adapter, client } = await boot()
    adapter.receive({ from: 'eli', text: 'first' })
    adapter.receive({ from: 'eli', text: 'second' })
    adapter.receive({ from: 'stranger', text: 'not explicit' })
    const seen: HostTrigger[] = []
    const feed = new TriggerFeed(client, async t => { seen.push(t) })
    expect(await feed.poll()).toBe(2)
    expect(seen.map(t => [t.text, t.senderClass, t.threadId])).toEqual([['first', 'owner', 'fake:eli'], ['second', 'owner', 'fake:eli']])
    await sleep(1200)
    expect(await feed.poll()).toBe(0)
  })

  it('a Trigger claimed by a host that died is offered again after the lease', async () => {
    const { adapter, client } = await boot()
    adapter.receive({ from: 'eli', text: 'do the thing' })
    const crashing = new TriggerFeed(client, async () => { throw new Error('host died mid-handover') })
    await expect(crashing.poll()).rejects.toThrow(/host died/)
    const handled: string[] = []
    const healthy = new TriggerFeed(client, async t => { handled.push(t.text) }, { heartbeatMs: 0 })
    expect(await healthy.poll()).toBe(0)
    await sleep(1200)
    expect(await healthy.poll()).toBe(1)
    expect(handled).toEqual(['do the thing'])
  })

  it('while the host is down, an explicit message gets exactly one restart ack, which takes the request\'s ack key', async () => {
    const { adapter, client } = await boot()
    adapter.receive({ from: 'eli', text: 'are you there?' })
    await sleep(1500)
    expect(adapter.sent).toHaveLength(1)
    expect(adapter.sent[0]!.text).toMatch(/^Got it\. The agent is restarting; I'll answer by ≈\d\d:\d\d\.$/)
    expect(adapter.sent[0]!.replyToPlatformMessageId).toMatch(/^m-/)
    await sleep(300)
    expect(adapter.sent).toHaveLength(1)
    const { triggers } = await client.call('triggers.claim', { max: 10 })
    await expect(client.call('gateway.enqueue', { threadId: 'fake:eli', purpose: 'ack', text: 'On it.', idempotencyKey: `ack:${triggers[0]!.triggerId}` }))
      .rejects.toMatchObject({ code: 'duplicate' })
  })

  it('a host that heartbeats suppresses the restart ack; gateway.enqueue sends with caps enforced in the kernel', async () => {
    const { adapter, client } = await boot()
    const feed = new TriggerFeed(client, async () => {}, { heartbeatMs: 0 })
    adapter.receive({ from: 'eli', text: 'hello' })
    for (let i = 0; i < 5; i++) {
      await client.call('host.heartbeat', {})
      await sleep(300)
    }
    expect(adapter.sent).toHaveLength(0)
    await feed.poll()
    const long = Array.from({ length: 200 }, () => 'w').join(' ')
    await expect(client.call('gateway.enqueue', { threadId: 'fake:eli', purpose: 'answer', text: long, idempotencyKey: 'answer:x' }))
      .rejects.toMatchObject({ code: 'word-cap' })
    await client.call('gateway.enqueue', { threadId: 'fake:eli', purpose: 'answer', text: 'Hello back.', idempotencyKey: 'answer:y' })
    await sleep(200)
    expect(adapter.sent.map(m => m.text)).toEqual(['Hello back.'])
  })
})

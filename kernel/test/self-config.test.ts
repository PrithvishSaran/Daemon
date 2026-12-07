import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import { KernelClient } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
const clients: KernelClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const k of running.splice(0)) await k.stop()
})

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** Owner `eli` on the fake platform, and the host's view: the claimed Trigger of each message. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 30 })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  clients.push(client)
  const say = async (from: string, text: string) => {
    adapter.receive({ from, text })
    let trigger: { triggerId: string, personId: string | null } | undefined
    const deadline = Date.now() + 3000
    while (!trigger && Date.now() < deadline) {
      const { triggers } = await client.call('triggers.claim', { max: 5 })
      trigger = triggers.find(t => t.text === text)
      if (!trigger) await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (!trigger) throw new Error(`no Trigger for "${text}"`)
    return trigger
  }
  return { adapter, client, say }
}

describe('the owner\'s Desk can read daemon\'s state and settings, and change settings only by the owner\'s press', () => {
  it('self.status answers memory and learning from the live install; policy.view reads a setting', async () => {
    const { client, say } = await boot()
    const trigger = await say('eli', 'do you have memory?')
    const { lines } = await client.call('self.status', { personId: trigger.personId! })
    expect(lines.join('\n')).toMatch(/Memory across conversations: on \(Level 0/)
    // On by default; the off wording is covered by the memory command tests.
    expect(lines.join('\n')).toMatch(/Memory Level 1 .*: on\./)
    expect(lines.join('\n')).toMatch(/Learning from its own work .*: off; the owner picks a mode \(low, efficient, high or custom\)/)
    expect(lines.join('\n')).toMatch(/Self-improvement search .*: not running: Evolve is off/)
    expect(await client.call('policy.view', { path: 'learner.enabled' })).toMatchObject({ path: 'learner.enabled', value: false })
    await expect(client.call('policy.view', { path: 'learner.nope' })).rejects.toThrow(/no setting learner.nope/)
  })

  it('a proposed change shows every changed value with Apply / Discard; Apply stores a new revision, a second press does nothing', async () => {
    const { adapter, client, say } = await boot()
    const before = (await client.call('policy.current', {})).revision
    const trigger = await say('eli', 'turn learning on')
    const { changeId } = await client.call('policy.changePropose', { triggerId: trigger.triggerId, patch: { learner: { enabled: true, consolidateAt: '03:00' } }, summary: 'Turn learning on at 03:00' })
    await eventually(() => adapter.sent.some(m => m.text.startsWith('Settings change:')))
    const card = adapter.sent.find(m => m.text.startsWith('Settings change:'))!
    expect(card.text).toBe('Settings change: Turn learning on at 03:00\n- learner.enabled: false → true\n- learner.consolidateAt: "02:30" → "03:00"\nApply it?')
    expect(card.buttons.map(b => b.label)).toEqual(['Apply', 'Discard'])
    expect((await client.call('policy.current', {})).revision).toBe(before)

    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `p:${changeId}:apply` } })
    await eventually(() => adapter.sent.some(m => m.text.startsWith('Applied:')))
    const after = await client.call('policy.current', {})
    expect(after).toMatchObject({ revision: before + 1, author: 'owner-button' })
    expect(after.policy.learner).toMatchObject({ enabled: true, consolidateAt: '03:00' })
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `p:${changeId}:apply` } })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect((await client.call('policy.current', {})).revision).toBe(before + 1)
  })

  it('refuses a change from anyone but the owner, to prices or quota, one that is not a valid Policy, or one that changes nothing; Discard leaves settings alone', async () => {
    const { adapter, client, say } = await boot()
    const before = (await client.call('policy.current', {})).revision
    adapter.receive({ from: 'sam', text: 'hello' })
    await eventually(() => adapter.sent.length === 1)
    const code = /code: (\S{4}-\S{4})/.exec(adapter.sent[0]!.text)![1]!
    adapter.receive({ from: 'eli', text: '', command: { name: 'pair', args: `${code.toLowerCase()} as Sam` } })
    await eventually(() => adapter.sent.length === 2)
    const sam = await say('sam', 'turn learning on')
    await expect(client.call('policy.changePropose', { triggerId: sam.triggerId, patch: { learner: { enabled: true } }, summary: 's' })).rejects.toThrow(/only the owner can change settings/)
    const owner = await say('eli', 'x')
    await expect(client.call('policy.changePropose', { triggerId: owner.triggerId, patch: { models: {} }, summary: 's' })).rejects.toThrow(/only be changed in policy\/pending.yaml/)
    await expect(client.call('policy.changePropose', { triggerId: owner.triggerId, patch: { learner: { seeds: 0 } }, summary: 's' })).rejects.toThrow(/not a valid Policy: learner.seeds/)
    await expect(client.call('policy.changePropose', { triggerId: owner.triggerId, patch: { learner: { enabled: false } }, summary: 's' })).rejects.toThrow(/changes nothing/)
    expect((await client.call('self.status', { personId: sam.personId! })).lines).toEqual([expect.stringMatching(/^What daemon remembers and learns is set by its owner/)])
    const t2 = await say('eli', 'shorter answers please')
    const { changeId } = await client.call('policy.changePropose', { triggerId: t2.triggerId, patch: { gateway: { wordCaps: { answer: 80 } } }, summary: 'Shorter answers' })
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `p:${changeId}:discard` } })
    await eventually(() => adapter.sent.some(m => m.text === 'Discarded; the settings are unchanged.'))
    expect((await client.call('policy.current', {})).revision).toBe(before)
  })

  it('the owner\'s change from the daemon app applies at once with the same checks, and says what changed', async () => {
    const { adapter, client } = await boot()
    const before = (await client.call('policy.current', {})).revision
    const result = await client.call('policy.changeApply', { patch: { learner: { enabled: true } }, summary: 'Turn learning on', actor: 'owner:app' })
    expect(result).toEqual({ revision: before + 1, text: `Applied: settings are now at revision ${before + 1}.\n- learner.enabled: false → true` })
    expect(await client.call('policy.current', {})).toMatchObject({ revision: before + 1, author: 'owner:app', policy: { learner: { enabled: true } } })
    await expect(client.call('policy.changeApply', { patch: { quota: {} }, summary: 's', actor: 'owner:app' })).rejects.toThrow(/only be changed in policy\/pending.yaml/)
    await expect(client.call('policy.changeApply', { patch: { learner: { seeds: 0 } }, summary: 's', actor: 'owner:app' })).rejects.toThrow(/not a valid Policy/)
    await expect(client.call('policy.changeApply', { patch: { learner: { enabled: true } }, summary: 's', actor: 'owner:app' })).rejects.toThrow(/changes nothing/)
    expect((await client.call('policy.current', {})).revision).toBe(before + 1)
    expect(adapter.sent).toEqual([])
  })
})

import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
afterEach(async () => {
  for (const k of running.splice(0)) await k.stop()
})

async function boot(paths: DaemonPaths, adapter = new FakeAdapter()): Promise<{ kernel: RunningKernel, adapter: FakeAdapter }> {
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  running.push(kernel)
  return { kernel, adapter }
}

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function writeOwner(paths: DaemonPaths): void {
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
}

function gateResults(paths: DaemonPaths): Array<{ account_id: string, gate_result: string | null }> {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare('SELECT account_id, gate_result FROM triggers ORDER BY created_at').all() as Array<{ account_id: string, gate_result: string | null }>
  } finally {
    db.close()
  }
}

describe('gateway end to end (kernel + fake adapter)', () => {
  it('an unknown DM gets exactly one pairing message; a second DM within the hour gets none', async () => {
    const { adapter } = await boot(tempHome())
    adapter.receive({ from: 'stranger', text: 'hello?' })
    await eventually(() => adapter.sent.length === 1)
    adapter.receive({ from: 'stranger', text: 'anyone there?' })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(adapter.sent).toHaveLength(1)
    expect(adapter.sent[0]!.text).toMatch(/send my owner this code: [0-9A-Z]{4}-[0-9A-Z]{4}/)
    expect(adapter.sent[0]!.platformChatId).toBe('stranger')
  })

  it('owner.yaml written while running is picked up; the owner addressing the agent is explicit and the kernel sends nothing', async () => {
    const paths = tempHome()
    const { adapter } = await boot(paths)
    writeOwner(paths)
    await new Promise(resolve => setTimeout(resolve, 150))
    adapter.receive({ from: 'eli', text: 'what is on today?' })
    await eventually(() => gateResults(paths).length === 1)
    expect(gateResults(paths)).toEqual([{ account_id: 'fake:eli', gate_result: 'explicit' }])
    expect(adapter.sent).toHaveLength(0)
  })

  it('a Trigger stored before a crash is gated exactly once on restart', async () => {
    const paths = tempHome()
    const first = await boot(paths)
    const stored = first.kernel.gateway.intake.accept({
      platform: 'fake', platformEventId: 'x1', account: { platformUserId: 'stranger', isBot: false },
      conversation: { platformChatId: 'stranger', kind: 'dm' }, addressedToAgent: true, text: 'hi', quoted: [], raw: {},
    }, { floodPerMinute: 20, listedBots: [] })
    expect(stored.status).toBe('stored')
    expect(gateResults(paths)).toEqual([{ account_id: 'fake:stranger', gate_result: null }])
    await running.pop()!.stop()

    const second = await boot(paths)
    expect(gateResults(paths)).toEqual([{ account_id: 'fake:stranger', gate_result: 'pair' }])
    await eventually(() => second.adapter.sent.length === 1)
    await running.pop()!.stop()

    const third = await boot(paths)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(third.adapter.sent).toHaveLength(0)
  })

  it('kill switch: messages are held and Triggers return hold; resume re-gates and sends in order', async () => {
    const paths = tempHome()
    writeOwner(paths)
    const { kernel, adapter } = await boot(paths)
    kernel.gateway.pause('test')
    adapter.receive({ from: 'stranger', text: 'hi' })
    adapter.receive({ from: 'eli', text: 'status?' })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(gateResults(paths).map(r => r.gate_result)).toEqual(['hold', 'hold'])
    expect(adapter.sent).toHaveLength(0)
    kernel.gateway.resume('test')
    expect(gateResults(paths).map(r => r.gate_result)).toEqual(['pair', 'explicit'])
    await eventually(() => adapter.sent.length === 1)
  })

  it('a flooding stranger triggers one alert to the owner', async () => {
    const paths = tempHome()
    writeOwner(paths)
    const { adapter } = await boot(paths)
    adapter.receive({ from: 'eli', text: 'hi' })
    for (let i = 0; i < 40; i++) adapter.receive({ from: 'flooder', text: `spam ${i}` })
    await eventually(() => adapter.sent.some(m => m.platformChatId === 'eli'))
    await new Promise(resolve => setTimeout(resolve, 200))
    const alerts = adapter.sent.filter(m => m.platformChatId === 'eli')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.text).toMatch(/Throttled fake:flooder/)
  })
})

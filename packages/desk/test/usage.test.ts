import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, withReadOnly } from '@daemon/core'
import { type RunningKernel, startKernel } from '@daemon/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { lastDeskModel } from '../src/memory-runner.ts'
import { deskUsageListener } from '../src/usage.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-desk-usage-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const paths = resolvePaths({ DAEMON_HOME: dir })
  let kernel: RunningKernel = await startKernel({ paths, tickMs: 50 })
  cleanups.push(() => kernel.stop())
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  const spend = () => withReadOnly(paths.dbPath, db => db.prepare('SELECT request_id, role, input FROM spend ORDER BY seq').all())
  return {
    client, spend, paths,
    down: async () => {
      await kernel.stop()
      await client.call('health', {}).catch(() => {})
    },
    up: async () => { kernel = await startKernel({ paths, tickMs: 50 }) },
  }
}

const settled = (input: number, model = 'gpt-6.1-terra') => ({ type: 'assistant/message', seq: 3, data: { usage: { inputTokens: input, outputTokens: 10 }, message: { source: { model } } } })

async function eventually(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('Desk usage metering', () => {
  it('a model call that settles while the kernel is down is recorded once it is back', async () => {
    const { client, spend, down, up } = await boot()
    const listen = deskUsageListener(client)
    await down()
    listen({ id: 'desk-eli-1' }, settled(500))
    await new Promise(resolve => setTimeout(resolve, 300))
    await up()
    await eventually(() => spend().length === 1, 8000)
    expect(spend()).toEqual([{ request_id: 'desk-eli-1:3', role: 'desk', input: 500 }])
  }, 15_000)

  it('meters the owner\'s app chats (and their subagents) as the Desk, and Evolve\'s runs as the learner', async () => {
    const { client, spend } = await boot()
    const listen = deskUsageListener(client)
    listen({ id: '019a7c2e-app-chat' }, settled(100))
    listen({ id: '019a7c2f-workflow-child' }, settled(200))
    listen({ id: 'evolve-1234' }, settled(300))
    await eventually(() => spend().length === 3, 3000)
    expect(spend()).toEqual([
      { request_id: '019a7c2e-app-chat:3', role: 'desk', input: 100 },
      { request_id: '019a7c2f-workflow-child:3', role: 'desk', input: 200 },
      { request_id: 'evolve-1234:3', role: 'learner', input: 300 },
    ])
  })

  it('the memory lane keeps following the Desk\'s model, not an app chat\'s', async () => {
    const { client, spend, paths } = await boot()
    const listen = deskUsageListener(client)
    listen({ id: 'desk-eli-1' }, settled(100, 'gpt-6.1-terra'))
    listen({ id: '019a7c2e-app-chat' }, settled(100, 'gpt-6.2-sol'))
    await eventually(() => spend().length === 2, 3000)
    expect(lastDeskModel(paths).model).toBe('gpt-6.1-terra')
  })
})

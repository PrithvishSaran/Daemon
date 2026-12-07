import { DiscordAdapter } from '@daemon/adapter-discord'
import { FakeDiscord, TEST_TOKEN, dcMessage } from '@daemon/adapter-discord/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAdapters, loadGatewayConfig } from '../src/gateway/config.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('Discord through the kernel', () => {
  it('an unknown Discord user gets the pairing message, sent with no pings allowed', async () => {
    const fake = new FakeDiscord()
    const { apiBase, gatewayUrl } = await fake.listen()
    cleanups.push(() => fake.close())
    const discord = new DiscordAdapter({ token: () => TEST_TOKEN, apiBase, gatewayUrl })
    const kernel: RunningKernel = await startKernel({ paths: tempHome(), adapters: [discord], tickMs: 50 })
    cleanups.unshift(() => kernel.stop())
    await eventually(() => fake.identifies === 1)
    fake.dispatch('MESSAGE_CREATE', dcMessage('55', 'hello?'))
    await eventually(() => fake.sentMessages.length === 1)
    expect(fake.sentMessages[0]).toMatchObject({ allowed_mentions: { parse: [] } })
    expect(String(fake.sentMessages[0]!.content)).toMatch(/send my owner this code/)
  })

  it('gateway.yaml with nothing enabled builds no adapters', () => {
    const home = tempHome()
    expect(buildAdapters(loadGatewayConfig(home), home)).toEqual([])
  })
})

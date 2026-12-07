import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { TelegramAdapter } from '@daemon/adapter-telegram'
import { FakeTelegram, TEST_TOKEN, dmUpdate } from '@daemon/adapter-telegram/testing'
import type { DaemonPaths } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { credentialResolver, readCredential } from '../src/credentials.ts'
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

async function bootWithTelegram(paths: DaemonPaths, fake: FakeTelegram, extra: FakeAdapter[] = []) {
  const apiBase = await fake.listen()
  cleanups.push(() => fake.close())
  const telegram = new TelegramAdapter({ token: () => TEST_TOKEN, apiBase, pollTimeoutSeconds: 1, maxBackoffMs: 100 })
  const kernel: RunningKernel = await startKernel({ paths, adapters: [telegram, ...extra], tickMs: 50 })
  cleanups.unshift(() => kernel.stop())
  return kernel
}

function envelopeCount(paths: DaemonPaths): number {
  const db = openReadOnly(paths.dbPath)
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM envelopes').get() as { n: number }).n
  } finally {
    db.close()
  }
}

describe('credentials', () => {
  it('reads refs from the store first, then the environment, and names only the key when unset', () => {
    const store = join(tempHome().dshHome, '.credentials.yaml')
    mkdirSync(join(store, '..'), { recursive: true })
    writeFileSync(store, 'version: 1\nrefs:\n  TELEGRAM_BOT_TOKEN: from-store\n')
    expect(readCredential(store, 'TELEGRAM_BOT_TOKEN', { TELEGRAM_BOT_TOKEN: 'from-env' })).toBe('from-store')
    expect(readCredential(store, 'DISCORD_BOT_TOKEN', { DISCORD_BOT_TOKEN: 'from-env' })).toBe('from-env')
    expect(readCredential(join(store, '..', 'missing.yaml'), 'X', {})).toBeUndefined()
    expect(() => credentialResolver(store, 'NOT_SET_ANYWHERE')()).toThrow(/^NOT_SET_ANYWHERE is not set in /)
  })
})

describe('Telegram through the kernel', () => {
  it('the same update delivered twice is stored once, and the offset is persisted', async () => {
    const paths = tempHome()
    const fake = new FakeTelegram()
    const update = dmUpdate(42, 'hello')
    fake.updates.push(update, update)
    await bootWithTelegram(paths, fake)
    await eventually(() => fake.calls.filter(c => c.method === 'getUpdates').length >= 2)
    expect(envelopeCount(paths)).toBe(1)
    const db = openReadOnly(paths.dbPath)
    expect(db.prepare("SELECT value FROM kernel_state WHERE key = 'adapter:telegram:offset'").get()).toEqual({ value: String(update.update_id + 1) })
    db.close()
  })

  it('an unknown Telegram user gets the pairing message through sendMessage', async () => {
    const fake = new FakeTelegram()
    fake.updates.push(dmUpdate(77, 'hi there'))
    await bootWithTelegram(tempHome(), fake)
    await eventually(() => fake.sent.length === 1)
    expect(fake.sent[0]).toMatchObject({ chat_id: '77' })
    expect(String(fake.sent[0]!.text)).toMatch(/send my owner this code/)
  })

  it('a revoked token stops the adapter and alerts the owner on another platform', async () => {
    const paths = tempHome()
    mkdirSync(paths.osHome, { recursive: true })
    writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
    const fakePlatform = new FakeAdapter()
    const fake = new FakeTelegram()
    fake.tokenRevoked = true
    await bootWithTelegram(paths, fake, [fakePlatform])
    fakePlatform.receive({ from: 'eli', text: 'hi' })
    await eventually(() => fakePlatform.sent.some(m => /telegram connection stopped/.test(m.text)))
    expect(fakePlatform.sent.find(m => /telegram/.test(m.text))!.text).not.toContain(TEST_TOKEN)
  })
})

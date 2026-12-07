import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { WebAdapter } from '@daemon/adapter-web'
import { gatewaySuite } from './gateway-suite.ts'

gatewaySuite('the panel chat (web)', async () => {
  let current: WebAdapter | null = null
  const sent: Array<{ chat: string, text: string, buttons: string[] }> = []
  let failures = 0
  return {
    platform: 'web',
    ownerAccount: 'web:owner',
    pairs: false,
    ownerOnly: true,
    adapter: () => {
      const adapter = new WebAdapter()
      // What the panel reads back from the kernel; recorded here as the platform's "delivery".
      const send = adapter.send.bind(adapter)
      adapter.send = async (message) => {
        if (failures > 0) {
          failures--
          throw new Error('panel unavailable')
        }
        sent.push({ chat: message.platformChatId, text: message.text, buttons: message.buttons.map(b => b.id) })
        return send(message)
      }
      current = adapter
      return adapter
    },
    direct: async (_user, text, options = {}) => {
      for (let i = 0; i < 200; i++) {
        try {
          current!.post({ id: options.key ? `key-${options.key}-0000` : randomUUID(), text })
          return
        } catch {
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
    },
    sent: () => sent,
    failNextSends: (n) => { failures = n },
    close: async () => {},
  }
})

describe('the panel chat without owner.yaml', () => {
  it('its one account is linked to the owner at boot, so a panel message is explicit', async () => {
    const { mkdirSync } = await import('node:fs')
    const { openReadOnly } = await import('@daemon/core')
    const { startKernel } = await import('../src/kernel.ts')
    const { tempHome } = await import('./helpers.ts')
    const paths = tempHome()
    mkdirSync(paths.osHome, { recursive: true })
    const web = new WebAdapter()
    const kernel = await startKernel({ paths, adapters: [web], tickMs: 30 })
    try {
      for (let i = 0; i < 100; i++) {
        try {
          web.post({ id: 'first-message', text: 'hello from the panel' })
          break
        } catch {
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200))
      const db = openReadOnly(paths.dbPath)
      try {
        expect(db.prepare('SELECT sender_class, gate_result FROM triggers').all()).toEqual([{ sender_class: 'owner', gate_result: 'explicit' }])
        expect(db.prepare("SELECT actor FROM ledger WHERE kind = 'identity.owner'").all()).toEqual([{ actor: 'adapter' }])
      } finally {
        db.close()
      }
    } finally {
      await kernel.stop()
    }
  })
})

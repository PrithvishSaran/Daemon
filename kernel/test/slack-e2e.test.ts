import { SlackAdapter } from '@daemon/adapter-slack'
import { APP_TOKEN, BOT_TOKEN, FakeSlack, messageFrame } from '@daemon/adapter-slack/testing'
import { gatewaySuite } from './gateway-suite.ts'

gatewaySuite('Slack (Socket Mode)', async () => {
  const fake = new FakeSlack()
  const apiBase = await fake.listen()
  // A new adapter (a restart) must have its own socket before anyone writes.
  let expected = 0
  const ready = async () => {
    for (let i = 0; i < 250 && (fake.opened < expected || fake.connected === 0); i++) await new Promise(resolve => setTimeout(resolve, 20))
  }
  return {
    platform: 'slack',
    ownerAccount: 'slack:U0OWNER',
    pairs: true,
    adapter: () => {
      expected = fake.opened + 1
      return new SlackAdapter({ botToken: () => BOT_TOKEN, appToken: () => APP_TOKEN, apiBase, maxBackoffMs: 100 })
    },
    direct: async (user, text, options = {}) => {
      await ready()
      fake.push(messageFrame({
        user, channel: `D${user}`, text: options.quoted ? `${text}\n&gt; ${options.quoted}` : text,
        ...options.key ? { ts: `1700000000.${options.key.replace(/\W/g, '').padEnd(6, '0').slice(0, 6)}` } : {},
      }))
    },
    sent: () => fake.posts.map(p => ({
      chat: String(p.channel), text: String(p.text),
      buttons: ((p.blocks as Array<{ type: string, elements?: Array<{ action_id: string }> }> | undefined) ?? []).flatMap(b => b.elements?.map(e => e.action_id) ?? []),
    })),
    failNextSends: (n) => { fake.failPosts = n },
    close: () => fake.close(),
  }
})

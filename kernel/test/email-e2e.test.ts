import { EmailAdapter, parseMail } from '@daemon/adapter-email'
import { DAEMON_ADDRESS, FakeMail, PASSWORD, USER, mail } from '@daemon/adapter-email/testing'
import { gatewaySuite } from './gateway-suite.ts'

gatewaySuite('email (IMAP + SMTP)', async () => {
  const fake = new FakeMail()
  const { imapPort, smtpPort } = await fake.listen()
  const address = (user: string) => (user.includes('@') ? user : `${user}@example.org`)
  return {
    platform: 'email',
    ownerAccount: 'email:eli@example.org',
    pairs: false,
    adapter: () => new EmailAdapter({
      address: DAEMON_ADDRESS, user: USER, password: () => PASSWORD, idleMs: 200, maxBackoffMs: 100,
      imap: { host: '127.0.0.1', port: imapPort, secure: false }, smtp: { host: '127.0.0.1', port: smtpPort, secure: false },
    }),
    direct: async (user, text, options = {}) => {
      fake.deliver(mail({ from: address(user), text, ...options.key ? { messageId: `<${options.key}@example.org>` } : {}, ...options.quoted ? { quoted: options.quoted } : {} }))
    },
    sent: () => fake.sent.map((s) => {
      const parsed = parseMail(s.raw)
      const words = /\n\nReply with one of: (.+)$/.exec(parsed.own)?.[1]?.split(' / ') ?? []
      return { chat: s.to.join(','), text: parsed.own.replace(/\n\nReply with one of: .+$/, ''), buttons: words }
    }),
    failNextSends: (n) => { fake.failSends = n },
    close: () => fake.close(),
  }
})

import { GitHubAdapter } from '@daemon/adapter-github'
import { BOT_LOGIN, FakeGitHub, SECRET, TOKEN, comment, deliver } from '@daemon/adapter-github/testing'
import { gatewaySuite } from './gateway-suite.ts'

gatewaySuite('GitHub (webhooks + REST)', async () => {
  const fake = new FakeGitHub()
  const apiBase = await fake.listen()
  let current: GitHubAdapter | null = null
  return {
    platform: 'github',
    ownerAccount: 'github:eli-gh',
    pairs: false,
    adapter: () => {
      current = new GitHubAdapter({ token: () => TOKEN, webhookSecret: () => SECRET, port: 0, apiBase })
      return current
    },
    direct: async (user, text, options = {}) => {
      const port = await current!.ready
      const body = `@${BOT_LOGIN} ${text}${options.quoted ? `\n\n> ${options.quoted}` : ''}`
      await deliver(port, 'issue_comment', comment(user, body), options.key ? { delivery: options.key } : {})
    },
    sent: () => fake.comments.map(c => ({
      chat: c.repo, text: c.body.replace(/\n\nReply with one of: .+$/, ''),
      buttons: /\n\nReply with one of: (.+)$/.exec(c.body)?.[1]?.split(' / ') ?? [],
    })),
    failNextSends: (n) => { fake.failPosts = n },
    close: () => fake.close(),
  }
})

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolvePaths } from '@daemon/contract'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
// The kernel's own reader: what setup writes must pass its strict schema, or the kernel cannot boot.
import { buildAdapters, loadGatewayConfig } from '../../../kernel/src/gateway/config.ts'
import { readPatchRowConfig, readYaml } from '../src/config-files.ts'
import { PROFILE, SETUP_PROFILE, type SetupContext, gatewayYaml, policyInbox, profilePatch, separateStore } from '../src/context.ts'
import { signInToModel } from '../src/sections/models.ts'
import { addOwnerAccount, recentDirectSenders } from '../src/sections/owner.ts'
import { connectPlatform } from '../src/sections/platforms.ts'
import { chooseStore } from '../src/sections/store.ts'
import type { SetupSession } from '../src/session.ts'
import type { Prompter } from '../src/terminal.ts'

const homes: string[] = []
afterEach(() => homes.splice(0).forEach(h => rmSync(h, { recursive: true, force: true })))

/** A person following a script: answers are consumed in order; everything said is recorded. */
function scripted(answers: string[]): Prompter & { said: string[] } {
  const said: string[] = []
  const next = () => answers.shift() ?? ''
  return {
    said,
    say: text => { said.push(text) },
    ask: async () => next(),
    secret: async () => next(),
    choose: async (_q, options) => {
      const answer = next()
      return (options.find(o => o.value === answer) ?? options[Number(answer) - 1] ?? options[0]!).value
    },
    confirm: async () => next() !== 'n',
    notice: text => { said.push(text) },
    prompt: async () => next() || null,
  }
}

function context(calls: unknown[], signInResult = 'authorized'): SetupContext {
  const home = mkdtempSync(join(tmpdir(), 'daemon-setup-sections-'))
  homes.push(home)
  const session = {
    call: async (request: { op: string }) => {
      calls.push(request)
      if (request.op === 'flows') {
        return [
          { key: 'llm-pi-ai/groq', label: 'Groq', methods: [{ id: 'api-key', label: 'API key' }] },
          { key: 'llm-pi-ai/anthropic', label: 'Anthropic', methods: [{ id: 'oauth', label: 'Claude login' }, { id: 'api-key', label: 'API key' }] },
          { key: 'deepseek-account-platform/default', label: 'DeepSeek', methods: [{ id: 'browser', label: 'Browser' }] },
        ]
      }
      if (request.op === 'sign-in') return signInResult
      return { stored: true }
    },
  } as unknown as SetupSession
  return { paths: resolvePaths({ DAEMON_HOME: home }), harnessDir: 'C:/h', nodePath: 'node', session: async () => session }
}

describe('setup sections', () => {
  it('store: the setup profile, the daemon profile and the kernel all point at the chosen store', async () => {
    const ctx = context([])
    const store = separateStore(ctx.paths)
    await chooseStore(ctx, scripted([store]))
    const expected = store.replaceAll('\\', '/')
    expect(readPatchRowConfig(profilePatch(ctx.paths, PROFILE), 'credentials')).toEqual({ path: expected })
    expect(readPatchRowConfig(profilePatch(ctx.paths, SETUP_PROFILE), 'credentials')).toEqual({ path: expected })
    expect(readYaml(gatewayYaml(ctx.paths)).credentialsFile).toBe(expected)
  })

  it('models: OAuth providers are offered first; a sign-in enables the route and the chosen models go to the Policy inbox', async () => {
    const calls: Array<{ op: string, key?: string, method?: string }> = []
    const ctx = context(calls)
    const ui = scripted(['llm-pi-ai/anthropic', 'oauth', 'y', 'claude-everyday', 'claude-big'])
    await signInToModel(ctx, ui)
    expect(calls.find(c => c.op === 'sign-in')).toEqual({ op: 'sign-in', key: 'llm-pi-ai/anthropic', method: 'oauth' })
    const providers = readPatchRowConfig(profilePatch(ctx.paths, PROFILE), 'llm-pi-ai')?.providers as Record<string, { models?: Array<{ id: string }> }>
    expect(Object.keys(providers)).toEqual(['openai-codex', 'anthropic'])
    expect(providers['openai-codex']!.models!.map(m => m.id)).toContain('gpt-6.1-terra')
    expect(readPatchRowConfig(profilePatch(ctx.paths, PROFILE), 'agent-default-model')).toEqual({ provider: 'anthropic', model: 'claude-everyday', reasoningEffort: 'medium' })
    expect(parse(readFileSync(policyInbox(ctx.paths), 'utf8'))).toEqual({
      routes: {
        default: { provider: 'anthropic', model: 'claude-everyday', effort: 'medium' },
        demanding: { provider: 'anthropic', model: 'claude-big', effort: 'high' },
      },
    })
  })

  it('models: a cancelled sign-in changes nothing', async () => {
    const ctx = context([], 'cancelled')
    await signInToModel(ctx, scripted(['llm-pi-ai/groq']))
    expect(existsSync(profilePatch(ctx.paths, PROFILE))).toBe(false)
    expect(existsSync(policyInbox(ctx.paths))).toBe(false)
  })

  it('platforms: the token goes to the credential store through dsh, never into a file daemon owns', async () => {
    const calls: Array<{ op: string, ref?: string, value?: string }> = []
    const ctx = context(calls)
    const ui = scripted(['telegram', '123456:SECRET-abcdefghijklmnopqrstuv'])
    await connectPlatform(ctx, ui)
    expect(calls).toEqual([{ op: 'set-key', ref: 'TELEGRAM_BOT_TOKEN', value: '123456:SECRET-abcdefghijklmnopqrstuv' }])
    expect(readYaml(gatewayYaml(ctx.paths)).telegram).toEqual({ enabled: true, tokenRef: 'TELEGRAM_BOT_TOKEN' })
    expect(readFileSync(gatewayYaml(ctx.paths), 'utf8')).not.toContain('SECRET')
    expect(ui.said.join('\n')).not.toContain('SECRET')
  })

  it('platforms: an empty token skips without changes', async () => {
    const calls: unknown[] = []
    const ctx = context(calls)
    await connectPlatform(ctx, scripted(['discord', '']))
    expect(calls).toEqual([])
    expect(existsSync(gatewayYaml(ctx.paths))).toBe(false)
  })

  it('platforms: Slack stores both tokens and the kernel builds the adapter from the file', async () => {
    const calls: Array<{ op: string, ref?: string, value?: string }> = []
    const ctx = context(calls)
    const ui = scripted(['slack', 'xoxb-BOTSECRET', 'xapp-APPSECRET'])
    await connectPlatform(ctx, ui)
    expect(calls).toEqual([
      { op: 'set-key', ref: 'SLACK_BOT_TOKEN', value: 'xoxb-BOTSECRET' },
      { op: 'set-key', ref: 'SLACK_APP_TOKEN', value: 'xapp-APPSECRET' },
    ])
    const config = loadGatewayConfig(ctx.paths)
    expect(config.slack).toEqual({ enabled: true, botTokenRef: 'SLACK_BOT_TOKEN', appTokenRef: 'SLACK_APP_TOKEN' })
    expect(buildAdapters(config, ctx.paths).map(a => a.platform)).toEqual(['slack'])
    expect(readFileSync(gatewayYaml(ctx.paths), 'utf8')).not.toContain('SECRET')
    expect(ui.said.join('\n')).not.toContain('SECRET')
  })

  it('platforms: a token pasted into the wrong prompt stores nothing', async () => {
    const calls: unknown[] = []
    const ctx = context(calls)
    const ui = scripted(['slack', 'xoxb-BOT', 'xoxb-BOT'])
    await connectPlatform(ctx, ui)
    expect(calls).toEqual([])
    expect(existsSync(gatewayYaml(ctx.paths))).toBe(false)
    expect(ui.said.at(-1)).toContain('starts with xapp-')
  })

  it('platforms: email asks for the mailbox, stores only the password, and the kernel accepts the settings', async () => {
    const calls: Array<{ op: string, ref?: string, value?: string }> = []
    const ctx = context(calls)
    await connectPlatform(ctx, scripted(['email', 'daemon@example.org', '', '', 'mail.example.org', 'PW-SECRET']))
    expect(calls).toEqual([{ op: 'set-key', ref: 'EMAIL_PASSWORD', value: 'PW-SECRET' }])
    expect(loadGatewayConfig(ctx.paths).email).toEqual({
      enabled: true,
      address: 'daemon@example.org',
      user: 'daemon@example.org',
      passwordRef: 'EMAIL_PASSWORD',
      imap: { host: 'imap.example.org', port: 993 },
      smtp: { host: 'mail.example.org', port: 465 },
    })
    expect(buildAdapters(loadGatewayConfig(ctx.paths), ctx.paths).map(a => a.platform)).toEqual(['email'])
    expect(readFileSync(gatewayYaml(ctx.paths), 'utf8')).not.toContain('PW-SECRET')
  })

  it('platforms: a malformed email address changes nothing', async () => {
    const calls: unknown[] = []
    const ctx = context(calls)
    await connectPlatform(ctx, scripted(['email', 'not-an-address']))
    expect(calls).toEqual([])
    expect(existsSync(gatewayYaml(ctx.paths))).toBe(false)
  })

  it('platforms: GitHub needs both the token and the webhook secret; a skipped second one stores neither', async () => {
    const calls: Array<{ op: string, ref?: string }> = []
    const skippedCtx = context(calls)
    await connectPlatform(skippedCtx, scripted(['github', 'ghp_TOKEN', '']))
    expect(calls).toEqual([])
    expect(existsSync(gatewayYaml(skippedCtx.paths))).toBe(false)

    const ctx = context(calls)
    await connectPlatform(ctx, scripted(['github', 'ghp_TOKEN', 'hook-secret']))
    expect(calls.map(c => c.ref)).toEqual(['GITHUB_TOKEN', 'GITHUB_WEBHOOK_SECRET'])
    expect(loadGatewayConfig(ctx.paths).github).toEqual({ enabled: true, port: 3092, tokenRef: 'GITHUB_TOKEN', webhookSecretRef: 'GITHUB_WEBHOOK_SECRET' })
  })

  it('owner: senders who wrote directly or addressed daemon are listed; group chatter, bots and unverified mail are not', () => {
    const ctx = context([])
    mkdirSync(dirname(ctx.paths.dbPath), { recursive: true })
    const db = new DatabaseSync(ctx.paths.dbPath)
    db.exec(`
      CREATE TABLE accounts (account_id TEXT PRIMARY KEY, display_name TEXT, is_bot INTEGER NOT NULL);
      CREATE TABLE threads (thread_id TEXT PRIMARY KEY, kind TEXT NOT NULL);
      CREATE TABLE envelopes (account_id TEXT NOT NULL, thread_id TEXT NOT NULL, received_at TEXT NOT NULL, addressed INTEGER NOT NULL);
      INSERT INTO threads VALUES ('t-dm', 'dm'), ('t-mail', 'email-thread'), ('t-repo', 'repo'), ('t-group', 'group');
    `)
    const now = new Date('2026-11-10T10:00:00Z')
    const at = new Date(now.getTime() - 60_000).toISOString()
    const rows: Array<[string, number, string, number]> = [
      ['slack:U1', 0, 't-dm', 0],
      ['email:me@example.org', 0, 't-mail', 1],
      ['email:unverified:me@example.org', 0, 't-mail', 1],
      ['github:octo', 0, 't-repo', 1],
      ['github:bystander', 0, 't-repo', 0],
      ['telegram:7', 0, 't-group', 0],
      ['slack:B9', 1, 't-dm', 0],
    ]
    for (const [account, isBot, thread, addressed] of rows) {
      db.prepare('INSERT INTO accounts VALUES (?, NULL, ?)').run(account, isBot)
      db.prepare('INSERT INTO envelopes VALUES (?, ?, ?, ?)').run(account, thread, at, addressed)
    }
    db.close()
    expect(recentDirectSenders(ctx, now).map(s => s.accountId).sort()).toEqual(['email:me@example.org', 'github:octo', 'slack:U1'])
  })

  it('owner: accounts are added to owner.yaml without duplicates', () => {
    const ctx = context([])
    addOwnerAccount(ctx, 'telegram:1')
    addOwnerAccount(ctx, 'discord:2')
    addOwnerAccount(ctx, 'telegram:1')
    expect(parse(readFileSync(ctx.paths.ownerFile, 'utf8'))).toEqual({ name: 'Owner', accounts: ['telegram:1', 'discord:2'] })
  })
})

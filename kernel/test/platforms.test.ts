import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { KernelClient } from '@daemon/core'
import { parse } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
const clients: KernelClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const k of running.splice(0)) await k.stop()
})

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/**
 * Owner `eli` on the fake platform; `gateway.yaml` (with a comment) points at a store that already
 * holds another key and a record. A platform change builds a FakeAdapter for that platform.
 */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const store = join(paths.osHome, 'creds', '.credentials.yaml')
  mkdirSync(join(paths.osHome, 'creds'))
  writeFileSync(store, 'version: 1\nrefs:\n  # the owner keeps this one\n  OTHER_KEY: keep-me\nrecords:\n  llm-x:\n    kind: api-key\n    value: k\n')
  const gatewayYaml = join(paths.osHome, 'gateway.yaml')
  writeFileSync(gatewayYaml, `# owner's note\ncredentialsFile: ${JSON.stringify(store)}\n`)
  const adapter = new FakeAdapter()
  const built: FakeAdapter[] = []
  const kernel = await startKernel({
    paths, adapters: [adapter], tickMs: 30,
    buildAdapter: (_config, platform) => {
      const a = new FakeAdapter(platform)
      built.push(a)
      return a
    },
  })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  clients.push(client)
  const say = async (from: string, text: string) => {
    adapter.receive({ from, text })
    let trigger: { triggerId: string } | undefined
    const deadline = Date.now() + 3000
    while (!trigger && Date.now() < deadline) {
      const { triggers } = await client.call('triggers.claim', { max: 5 })
      trigger = triggers.find(t => t.text === text)
      if (!trigger) await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (!trigger) throw new Error(`no Trigger for "${text}"`)
    return trigger
  }
  const telegram = async () => (await client.call('gateway.platforms', {})).platforms.find(p => p.id === 'telegram')!
  /** os.db and its WAL as bytes: a secret must not be anywhere in them. */
  const dbBytes = () => [paths.dbPath, `${paths.dbPath}-wal`].filter(existsSync).map(f => readFileSync(f).toString('latin1')).join('')
  return { paths, kernel, adapter, client, say, store, gatewayYaml, built, telegram, dbBytes }
}

describe('chat platforms change while daemon runs: tokens into the dsh store under its lock, gateway.yaml, adapter restarted', () => {
  it('the panel path saves the token beside what the store held, turns the platform on and connects it without a restart', async () => {
    const { kernel, client, store, gatewayYaml, built, telegram, dbBytes } = await boot()
    expect(await telegram()).toMatchObject({ enabled: false, state: 'off', secrets: [{ key: 'tokenRef', ref: 'TELEGRAM_BOT_TOKEN', set: false }] })

    const { text } = await client.call('gateway.platformApply', { change: { platform: 'telegram', enabled: true, secrets: { tokenRef: ` ${TOKEN} ` } }, actor: 'owner:panel' })
    expect(text).toBe('Telegram is saved and reconnecting now.')
    const doc = parse(readFileSync(store, 'utf8'))
    expect(doc).toEqual({ version: 1, refs: { OTHER_KEY: 'keep-me', TELEGRAM_BOT_TOKEN: TOKEN }, records: { 'llm-x': { kind: 'api-key', value: 'k' } } })
    expect(readFileSync(store, 'utf8')).toContain('# the owner keeps this one')
    expect(existsSync(`${store}.lock`)).toBe(false)
    expect(readFileSync(gatewayYaml, 'utf8')).toContain("# owner's note")
    expect(parse(readFileSync(gatewayYaml, 'utf8')).telegram).toEqual({ tokenRef: 'TELEGRAM_BOT_TOKEN', enabled: true })

    expect(built.map(a => a.platform)).toEqual(['telegram'])
    expect(kernel.gateway.adapterStatus()).toContainEqual({ platform: 'telegram', state: 'running' })
    expect(await telegram()).toMatchObject({ enabled: true, state: 'running', secrets: [{ set: true }] })
    // The new adapter is live: a stranger on it gets the pairing reply through it.
    built[0]!.receive({ from: 'sam', text: 'hi' })
    await eventually(() => built[0]!.sent.length === 1)
    expect(dbBytes()).not.toContain(TOKEN)
    expect(JSON.stringify(await client.call('gateway.platforms', {}))).not.toContain(TOKEN)

    // A rotated token restarts the adapter; turning it off stops it and keeps the token.
    await client.call('gateway.platformApply', { change: { platform: 'telegram', secrets: { tokenRef: TOKEN.replace('AAH', 'BBH') } }, actor: 'owner:panel' })
    expect(built).toHaveLength(2)
    expect(await client.call('gateway.platformApply', { change: { platform: 'telegram', enabled: false }, actor: 'owner:panel' })).toEqual({ text: 'Telegram is saved and off.' })
    expect(kernel.gateway.adapterStatus().map(s => s.platform)).toEqual(['fake'])
    expect(await telegram()).toMatchObject({ enabled: false, state: 'off', secrets: [{ set: true }] })
  })

  it('refuses a malformed token, turning on without one, an unknown setting, an invalid value and a change that changes nothing', async () => {
    const { client, gatewayYaml } = await boot()
    const apply = (change: Record<string, unknown>) => client.call('gateway.platformApply', { change: change as never, actor: 'owner:panel' })
    await expect(apply({ platform: 'slack', secrets: { botTokenRef: 'xapp-wrong' } })).rejects.toThrow(/not a Slack bot token \(it starts with xoxb-\)/)
    await expect(apply({ platform: 'discord', enabled: true })).rejects.toThrow(/Discord needs its Discord bot token before it can be on/)
    await expect(apply({ platform: 'github', settings: { nope: 1 } })).rejects.toThrow(/GitHub has no setting "nope"; it has port/)
    await expect(apply({ platform: 'github', settings: { port: -1 } })).rejects.toThrow(/gateway.yaml would not be valid: github.port/)
    await expect(apply({ platform: 'telegram', enabled: false })).rejects.toThrow(/changes nothing/)
    expect(parse(readFileSync(gatewayYaml, 'utf8'))).not.toHaveProperty('github')
  })

  it('email: an address fills in the hosts from its domain', async () => {
    const { client, gatewayYaml } = await boot()
    const email = async () => (await client.call('gateway.platforms', {})).platforms.find(p => p.id === 'email')!.settings
    expect(await email()).toMatchObject({ 'imap.host': null, 'smtp.host': null })
    await client.call('gateway.platformApply', { change: { platform: 'email', enabled: true, settings: { address: 'daemon@example.org' }, secrets: { passwordRef: 'app-password-1' } }, actor: 'owner:panel' })
    expect(parse(readFileSync(gatewayYaml, 'utf8')).email).toMatchObject({ address: 'daemon@example.org', imap: { host: 'imap.example.org' }, smtp: { host: 'smtp.example.org' }, enabled: true })
    expect(await email()).toMatchObject({ 'address': 'daemon@example.org', 'imap.host': 'imap.example.org', 'smtp.host': 'smtp.example.org' })
  })

  it('waits for a writer holding dsh\'s lock on the store instead of writing beside it', async () => {
    const { client, store } = await boot()
    writeFileSync(`${store}.lock`, `${process.pid}\n`)
    const started = Date.now()
    setTimeout(() => rmSync(`${store}.lock`), 400)
    await client.call('gateway.platformApply', { change: { platform: 'telegram', secrets: { tokenRef: TOKEN } }, actor: 'owner:panel' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
    expect(parse(readFileSync(store, 'utf8')).refs.TELEGRAM_BOT_TOKEN).toBe(TOKEN)
  })

  it('from chat the Desk only proposes: the owner sees the change without the secret and Apply connects it; nobody else can press', async () => {
    const { adapter, client, say, store, built, telegram, dbBytes } = await boot()
    const trigger = await say('eli', 'here is my telegram bot token')
    const { changeId } = await client.call('gateway.platformPropose', { triggerId: trigger.triggerId, change: { platform: 'telegram', enabled: true, secrets: { tokenRef: TOKEN } }, summary: 'Connect Telegram' })
    await eventually(() => adapter.sent.some(m => m.text.startsWith('Chat platform change:')))
    const card = adapter.sent.find(m => m.text.startsWith('Chat platform change:'))!
    expect(card.text).toBe('Chat platform change: Connect Telegram\n- telegram.enabled: false → true\n- TELEGRAM_BOT_TOKEN: new value (44 characters, ends …Dsaw)\nApply it? (This offer lasts an hour, or until daemon restarts.)')
    expect(card.buttons.map(b => b.label)).toEqual(['Apply', 'Discard'])
    expect(parse(readFileSync(store, 'utf8')).refs).not.toHaveProperty('TELEGRAM_BOT_TOKEN')
    expect(dbBytes()).not.toContain(TOKEN)

    // A paired stranger's press does nothing.
    adapter.receive({ from: 'sam', text: 'hello' })
    await eventually(() => adapter.sent.some(m => /code: /.test(m.text)))
    const code = /code: (\S{4}-\S{4})/.exec(adapter.sent.find(m => /code: /.test(m.text))!.text)![1]!
    adapter.receive({ from: 'eli', text: '', command: { name: 'pair', args: `${code.toLowerCase()} as Sam` } })
    await new Promise(resolve => setTimeout(resolve, 200))
    adapter.receive({ from: 'sam', text: '', command: { name: 'button', args: `g:${changeId}:apply` } })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(built).toHaveLength(0)

    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `g:${changeId}:apply` } })
    await eventually(() => adapter.sent.some(m => m.text === 'Applied: Telegram is saved and reconnecting now.'))
    expect(parse(readFileSync(store, 'utf8')).refs.TELEGRAM_BOT_TOKEN).toBe(TOKEN)
    expect(await telegram()).toMatchObject({ enabled: true, state: 'running' })
    // Pressed twice: nothing runs again. A press the kernel no longer holds says so.
    const sentBefore = adapter.sent.length
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `g:${changeId}:apply` } })
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: 'g:0123456789ab:apply' } })
    await eventually(() => adapter.sent.some(m => m.text.startsWith('That change is no longer waiting')))
    expect(adapter.sent).toHaveLength(sentBefore + 1)
    expect(built).toHaveLength(1)
    expect(dbBytes()).not.toContain(TOKEN)
  })

  it('Discard and a proposal from someone else than the owner change nothing', async () => {
    const { adapter, client, say, built } = await boot()
    const trigger = await say('eli', 'discord channels')
    await expect(client.call('gateway.platformPropose', { triggerId: trigger.triggerId, change: { platform: 'discord', enabled: true }, summary: 's' })).rejects.toThrow(/needs its Discord bot token/)
    const { changeId } = await client.call('gateway.platformPropose', { triggerId: trigger.triggerId, change: { platform: 'discord', settings: { freeResponseChannels: ['123'] } }, summary: 'Answer in #general' })
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: `g:${changeId}:discard` } })
    await eventually(() => adapter.sent.some(m => m.text === 'Discarded; the chat platforms are unchanged.'))
    expect(built).toHaveLength(0)
    expect((await client.call('gateway.platforms', {})).platforms.find(p => p.id === 'discord')!.settings).toEqual({ servers: [], freeResponseChannels: [] })
  })
})

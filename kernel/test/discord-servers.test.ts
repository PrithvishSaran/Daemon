import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { AdapterState, InboundEvent } from '@daemon/contract'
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

async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A Discord stand-in that records the servers the bot is in, as the real adapter does from GUILD_CREATE. */
class DiscordStandIn extends FakeAdapter {
  private readonly servers: Record<string, string>
  constructor(servers: Record<string, string>) {
    super('discord')
    this.servers = servers
  }

  override async start(sink: (event: InboundEvent) => void, signal: AbortSignal, state?: AdapterState): Promise<void> {
    state?.set('guilds', JSON.stringify(this.servers))
    await super.start(sink, signal)
  }
}

/** Owner `eli` on the fake platform (their home chat); Discord with two servers. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, '# the owner\'s accounts\naccounts: [fake:eli]\n')
  writeFileSync(join(paths.osHome, 'gateway.yaml'), `credentialsFile: ${JSON.stringify(join(paths.osHome, 'none.yaml'))}\n`)
  const home = new FakeAdapter()
  const discord = new DiscordStandIn({ '111111': 'Home', '222222': 'Strangers' })
  const kernel = await startKernel({ paths, adapters: [home, discord], tickMs: 30, buildAdapter: () => null })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  clients.push(client)
  const discordView = async () => (await client.call('gateway.platforms', {})).platforms.find(p => p.id === 'discord')!
  return { paths, home, discord, client, discordView }
}

describe('Discord servers: trusted by the owner, offered once', () => {
  it('each server the bot is in reaches the owner as one card; Trust lists it in gateway.yaml; a stranger cannot press', async () => {
    const { paths, home, client, discordView } = await boot()
    home.receive({ from: 'eli', text: 'hi' })
    await eventually(() => home.sent.filter(m => m.text.includes('which you have not trusted yet')).length === 2)
    const cards = home.sent.filter(m => m.text.includes('which you have not trusted yet'))
    expect(cards.map(c => c.buttons.map(b => b.id))).toEqual([['ds:111111:trust', 'ds:111111:ignore'], ['ds:222222:trust', 'ds:222222:ignore']])
    expect((await discordView()).servers).toEqual([{ id: '111111', name: 'Home', trusted: false }, { id: '222222', name: 'Strangers', trusted: false }])

    home.receive({ from: 'sam', text: 'hello' })
    await eventually(() => home.sent.some(m => /code: /.test(m.text)))
    const code = /code: (\S{4}-\S{4})/.exec(home.sent.find(m => /code: /.test(m.text))!.text)![1]!
    home.receive({ from: 'eli', text: '', command: { name: 'pair', args: `${code} as Sam` } })
    await new Promise(resolve => setTimeout(resolve, 150))
    home.receive({ from: 'sam', text: '', command: { name: 'button', args: 'ds:222222:trust' } })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect((await discordView()).servers!.every(s => !s.trusted)).toBe(true)

    home.receive({ from: 'eli', text: '', command: { name: 'button', args: 'ds:111111:trust' } })
    await eventually(() => home.sent.some(m => m.text === 'Trusted "Home": @mention daemon there.'))
    expect(parse(readFileSync(join(paths.osHome, 'gateway.yaml'), 'utf8')).discord.servers).toEqual(['111111'])
    expect((await discordView()).servers).toEqual([{ id: '111111', name: 'Home', trusted: true }, { id: '222222', name: 'Strangers', trusted: false }])
    home.receive({ from: 'eli', text: '', command: { name: 'button', args: 'ds:222222:ignore' } })
    await eventually(() => home.sent.some(m => m.text.startsWith('daemon keeps ignoring "Strangers"')))

    // Never offered twice.
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(home.sent.filter(m => m.text.includes('which you have not trusted yet'))).toHaveLength(2)
    void client
  })
})

describe('the owner\'s own accounts', () => {
  it('an account first met in a server can still ask for access by DM, and the owner claims it as theirs from the app', async () => {
    const { paths, discord, client, discordView } = await boot()
    discord.receive({ from: 'nets', text: 'hello daemon', chat: 'chan-1', kind: 'group', addressed: true })
    discord.receive({ from: 'nets', text: 'helllo', chat: 'dm-nets' })
    await eventually(() => discord.sent.some(m => m.text.includes('send my owner this code')))
    expect(discord.sent.find(m => m.text.includes('send my owner this code'))!.text).toMatch(/This is me/)

    const nets = (await discordView()).accounts!.find(a => a.accountId === 'discord:nets')!
    expect(nets).toMatchObject({ name: 'nets', owner: false, lastText: 'helllo' })
    const { text } = await client.call('identity.claimOwner', { accountId: 'discord:nets', actor: 'owner:app' })
    expect(text).toBe('nets (discord:nets) is now one of your accounts: daemon answers you there as its owner.')
    expect(readFileSync(paths.ownerFile, 'utf8')).toMatch(/^# the owner's accounts/)
    expect(parse(readFileSync(paths.ownerFile, 'utf8')).accounts).toEqual(['fake:eli', 'discord:nets'])
    expect((await discordView()).accounts![0]).toMatchObject({ accountId: 'discord:nets', owner: true })
    expect((await client.call('identity.claimOwner', { accountId: 'discord:nets', actor: 'owner:app' })).text).toBe('nets (discord:nets) is already yours.')
    await expect(client.call('identity.claimOwner', { accountId: 'discord:nobody', actor: 'owner:app' })).rejects.toThrow(/no account discord:nobody/)

    discord.receive({ from: 'nets', text: 'now you know me', chat: 'dm-nets' })
    await eventually(async () => (await client.call('triggers.claim', { max: 10 })).triggers.some(t => t.text === 'now you know me'))
  })
})

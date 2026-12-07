import { mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { FakeAdapter } from '@daemon/adapter-fake'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
afterEach(async () => {
  for (const k of running.splice(0)) await k.stop()
})

async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  running.push(kernel)
  const q = (sql: string) => {
    const db = new DatabaseSync(paths.dbPath, { readOnly: true })
    try { return db.prepare(sql).all() } finally { db.close() }
  }
  return { adapter, kernel, q }
}

describe('inbound messages past the schema\'s limits', () => {
  it('a long email-sized text, a long command and a long name are stored cut to the limits, and the platform keeps running', async () => {
    const { adapter, kernel, q } = await boot()
    const long = 'word '.repeat(20_000)
    expect(() => adapter.receive({ from: 'eli', text: long })).not.toThrow()
    expect(() => adapter.receive({ from: 'eli', text: `/remember ${long}`, command: { name: 'remember', args: long } })).not.toThrow()
    expect(() => adapter.receive({ from: 'eli', text: 'hi', kind: 'group', chat: 'team', title: 't'.repeat(300) })).not.toThrow()
    const sink = (adapter as unknown as { sink: (e: unknown) => void }).sink
    sink({ platform: 'fake', platformEventId: 'long-name', account: { platformUserId: 'ann', displayName: 'A'.repeat(300), isBot: false }, conversation: { platformChatId: 'ann', kind: 'dm' }, addressedToAgent: true, text: 'hello', quoted: [], raw: {} })
    adapter.receive({ from: 'eli', text: 'and a normal one' })
    const rows = q('SELECT length(text) AS n, command_name, length(command_args) AS a FROM envelopes ORDER BY received_at')
    expect(rows.map(r => Number(r.n))).toEqual([64 * 1024, 64 * 1024, 2, 5, 16])
    expect(q("SELECT length(title) AS n FROM threads WHERE title IS NOT NULL").map(r => Number(r.n))).toEqual([200])
    expect(q("SELECT length(display_name) AS n FROM accounts WHERE platform_user_id = 'ann'").map(r => Number(r.n))).toEqual([200])
    expect(rows[1]).toMatchObject({ command_name: 'remember', a: 4096 })
    expect(kernel.gateway.adapterStatus()).toEqual([{ platform: 'fake', state: 'running' }])
  })

  it('an event the gateway still cannot take is recorded and skipped, never thrown into the platform\'s connection', async () => {
    const { adapter, q } = await boot()
    const sink = (adapter as unknown as { sink: (e: unknown) => void }).sink
    expect(() => sink({ platform: 'fake', platformEventId: '', text: 'no id', raw: {} })).not.toThrow()
    adapter.receive({ from: 'eli', text: 'still here' })
    expect(q("SELECT text FROM envelopes").map(r => r.text)).toEqual(['still here'])
    expect(q("SELECT subject FROM ledger WHERE kind = 'intake.refused'").map(r => r.subject)).toEqual(['fake'])
  })
})

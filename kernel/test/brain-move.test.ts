import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FakeAdapter } from '@daemon/adapter-fake'
import { type DaemonPaths, KERNEL_EXIT_NOT_BRAIN } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { parse } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { stageBundle, verifyBundle } from '../src/brain/bundle.ts'
import { NotBrainError, processTimeZone } from '../src/brain/deployment.ts'
import { loadMigrations } from '../src/db/migrate.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const running: RunningKernel[] = []
const clients: KernelClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  for (const k of running.splice(0)) await k.stop()
})

async function eventually(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const read = <T>(paths: DaemonPaths, sql: string, ...params: string[]): T[] => {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/** An install with an owner on a fake chat and a credential store gateway.yaml points at. */
async function install(paths: DaemonPaths = tempHome()) {
  mkdirSync(join(paths.osHome, 'creds'), { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const store = join(paths.osHome, 'creds', '.credentials.yaml')
  if (!existsSync(store)) writeFileSync(store, 'version: 1\nrefs: {}\n')
  if (!existsSync(join(paths.osHome, 'gateway.yaml'))) writeFileSync(join(paths.osHome, 'gateway.yaml'), `credentialsFile: ${JSON.stringify(store)}\n`)
  const adapter = new FakeAdapter()
  let sealed = 0
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 30, buildAdapter: (_c, platform) => new FakeAdapter(platform), onSealed: () => { sealed++ } })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  clients.push(client)
  const command = async (name: string, args: string) => {
    const before = adapter.sent.length
    adapter.receive({ from: 'eli', text: `/${name} ${args}`.trim(), command: { name, args } })
    await eventually(() => adapter.sent.length > before)
    return adapter.sent.at(-1)!.text
  }
  return { paths, kernel, adapter, client, command, sealedCount: () => sealed }
}

/** The old brain: some history, a Telegram token, then /brain handover. Returns the bundle folder. */
async function handedOver() {
  const old = await install()
  old.adapter.receive({ from: 'eli', text: 'hello' })
  await eventually(() => read(old.paths, 'SELECT 1 FROM envelopes').length === 1)
  await old.command('remember', 'I take my coffee black')
  await old.client.call('gateway.platformApply', { change: { platform: 'telegram', enabled: true, secrets: { tokenRef: TOKEN } }, actor: 'owner:panel' })
  await old.command('brain', 'handover')
  await eventually(() => read(old.paths, "SELECT 1 FROM ledger WHERE kind = 'brain.bundle'").length === 1, 30_000)
  const counts = {
    persons: read(old.paths, 'SELECT COUNT(*) AS n FROM persons'), revisions: read(old.paths, 'SELECT COUNT(*) AS n FROM policy_revisions'),
    facts: read(old.paths, 'SELECT COUNT(*) AS n FROM mem_facts'), tickets: read(old.paths, 'SELECT COUNT(*) AS n FROM tickets'),
  }
  running.splice(running.indexOf(old.kernel), 1)
  await old.kernel.stop()
  return { old, bundle: join(old.paths.osHome, 'backups', 'handover-1'), counts }
}

/** A copy of a bundle with one change, its manifest kept consistent unless `keepManifest` is false. */
function tampered(bundle: string, change: (dir: string) => void): string {
  const dir = join(tempHome().osHome, 'tampered')
  cpSync(bundle, dir, { recursive: true })
  change(dir)
  return dir
}

function rehash(dir: string, file: string): void {
  const { createHash } = require('node:crypto') as typeof import('node:crypto')
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Array<{ path: string, bytes: number, sha256: string }> }
  const bytes = readFileSync(join(dir, file))
  const entry = manifest.files.find(f => f.path === file)!
  entry.bytes = bytes.length
  entry.sha256 = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
}

describe('moving the brain (tests 11–14)', () => {
  it('test 11: /brain handover stops the adapters, then seals, then writes the bundle; the kernel does not start again', async () => {
    const { old, bundle } = await handedOver()
    const order = read<{ kind: string }>(old.paths, "SELECT kind FROM ledger WHERE kind IN ('kernel.paused', 'brain.adapters-stopped', 'brain.sealed', 'brain.bundle') ORDER BY seq").map(r => r.kind)
    expect(order).toEqual(['kernel.paused', 'brain.adapters-stopped', 'brain.sealed', 'brain.bundle'])
    expect(old.adapter.sent.some(m => m.text === 'Handing over. This install stops answering now.')).toBe(true)
    expect(old.sealedCount()).toBe(1)
    const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ epoch: 1, schema: loadMigrations().length, timeZone: processTimeZone(), sealed: true, deployment: expect.any(String) })
    await expect(startKernel({ paths: old.paths })).rejects.toBeInstanceOf(NotBrainError)
    expect(KERNEL_EXIT_NOT_BRAIN).toBe(78)
  }, 60_000)

  it('a changed byte, a failing snapshot, a newer schema, an unsealed bundle and a live state are refused, and nothing changes', async () => {
    const { bundle } = await handedOver()
    const fresh = await install()
    running.splice(running.indexOf(fresh.kernel), 1)
    await fresh.kernel.stop()
    const live = readFileSync(fresh.paths.dbPath)
    const n = loadMigrations().length
    const v = (dir: string, flags = { takeover: false, replace: true }) => verifyBundle(dir, fresh.paths, n, flags)
    expect(v(tampered(bundle, d => writeFileSync(join(d, 'owner.yaml'), 'accounts: [fake:eve]\n')))).toMatchObject({ ok: false, refused: 'owner.yaml differs from the manifest' })
    expect(v(tampered(bundle, d => writeFileSync(join(d, 'rpc.key'), 'x')))).toMatchObject({ ok: false, refused: expect.stringContaining('must never travel') })
    expect(v(tampered(bundle, (d) => {
      const db = new DatabaseSync(join(d, 'os.db'))
      db.exec('INSERT INTO schema_migrations (version, name, applied_at) VALUES (9999, \'future\', \'x\')')
      db.close()
      rehash(d, 'os.db')
    }))).toMatchObject({ ok: false, refused: expect.stringContaining('update this install first') })
    expect(v(tampered(bundle, (d) => {
      const bytes = readFileSync(join(d, 'os.db'))
      bytes.fill(0xff, 4096, 8192)
      writeFileSync(join(d, 'os.db'), bytes)
      rehash(d, 'os.db')
    }))).toMatchObject({ ok: false, refused: expect.stringMatching(/integrity|cannot be opened/) })
    expect(v(tampered(bundle, (d) => {
      const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'))
      delete m.sealed
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(m))
    }))).toMatchObject({ ok: false, refused: expect.stringContaining('needs --takeover') })
    expect(v(bundle, { takeover: false, replace: false })).toMatchObject({ ok: false, refused: expect.stringContaining('--replace') })
    expect(readFileSync(fresh.paths.dbPath).equals(live)).toBe(true)
  }, 60_000)

  it('test 12: a good import, applied by the kernel: same rows, epoch + 1, paused, platforms off, this install\'s id and gateway.yaml, the old state kept aside', async () => {
    const { bundle, counts } = await handedOver()
    const fresh = await install()
    const installId = (parse(readFileSync(fresh.paths.osYaml, 'utf8')) as { installId: string }).installId
    running.splice(running.indexOf(fresh.kernel), 1)
    await fresh.kernel.stop()
    writeFileSync(join(fresh.paths.osHome, 'gateway.yaml'), `${readFileSync(join(fresh.paths.osHome, 'gateway.yaml'), 'utf8')}telegram:\n  tokenRef: OTHER\n  enabled: true\n`)
    const verified = verifyBundle(bundle, fresh.paths, loadMigrations().length, { takeover: false, replace: true })
    expect(verified.ok).toBe(true)
    stageBundle(bundle, fresh.paths, { takeover: false, replace: true })
    const moved = await install(fresh.paths)
    const p = moved.paths
    expect(read(p, 'SELECT epoch, sealed_at FROM deployment')).toEqual([{ epoch: 2, sealed_at: null }])
    expect({
      persons: read(p, 'SELECT COUNT(*) AS n FROM persons'), revisions: read(p, 'SELECT COUNT(*) AS n FROM policy_revisions'),
      facts: read(p, 'SELECT COUNT(*) AS n FROM mem_facts'), tickets: read(p, 'SELECT COUNT(*) AS n FROM tickets'),
    }).toEqual(counts)
    expect(moved.kernel.gateway.paused).toBe(true)
    expect((parse(readFileSync(p.osYaml, 'utf8')) as { installId: string }).installId).toBe(installId)
    expect(parse(readFileSync(join(p.osHome, 'gateway.yaml'), 'utf8')).telegram).toMatchObject({ enabled: false, tokenRef: 'OTHER' })
    expect(existsSync(join(p.osHome, 'gateway.imported.yaml'))).toBe(true)
    const aside = readdirSync(join(p.osHome, 'brain')).filter(d => d.startsWith('replaced-'))
    expect(aside).toHaveLength(1)
    expect(existsSync(join(p.osHome, 'brain', aside[0]!, 'os.db'))).toBe(true)
    // Chat platforms are off and replies are held: the panel shows the report, and resumes.
    const health = (await moved.client.call('panel.state', {})).health
    expect(health.find(h => h.kind === 'machine')?.text).toMatch(/^Imported\. daemon is paused until you send \/resume/)
    expect(await moved.client.call('panel.pause', { paused: false })).toEqual({ paused: false })
    // A new adapter numbers its messages from 1 again; a real platform's ids never repeat.
    moved.adapter.receive({ from: 'eli', text: '/brain', command: { name: 'brain', args: '' } }, 'after-move')
    await eventually(() => moved.adapter.sent.some(m => /brain of deployment .*, epoch 2/.test(m.text)))
    // Resumed: /brain no longer repeats the import report's "paused until you send /resume".
    expect(moved.adapter.sent.find(m => /brain of deployment/.test(m.text))!.text).not.toMatch(/paused until/)
    // A planned move may use the same token again.
    expect((await moved.client.call('gateway.platformApply', { change: { platform: 'telegram', enabled: true, secrets: { tokenRef: TOKEN } }, actor: 'owner:panel' })).text).toBe('Telegram is saved and reconnecting now.')
  }, 60_000)

  it('test 13: after a takeover, a token the replaced brain connected is refused until it is new', async () => {
    const { old, bundle } = await handedOver()
    // A takeover from a nightly backup: unsealed, and the old brain cannot be asked.
    const nightly = tampered(bundle, (d) => {
      const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'))
      delete m.sealed
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(m))
    })
    void old
    const fresh = tempHome()
    stageBundle(nightly, fresh, { takeover: true, replace: false })
    const moved = await install(fresh)
    const refused = await moved.client.call('gateway.platformApply', { change: { platform: 'telegram', enabled: true, secrets: { tokenRef: TOKEN } }, actor: 'owner:panel' }).catch((e: unknown) => e)
    expect(String(refused)).toMatch(/ran on the brain you replaced/)
    const other = '987654321:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
    expect((await moved.client.call('gateway.platformApply', { change: { platform: 'telegram', enabled: true, secrets: { tokenRef: other } }, actor: 'owner:panel' })).text).toBe('Telegram is saved and reconnecting now.')
  }, 60_000)

  it('test 14: a bundle from another time zone stays paused and names the TZ line', async () => {
    const { bundle } = await handedOver()
    const zone = processTimeZone() === 'Asia/Kolkata' ? 'America/Chicago' : 'Asia/Kolkata'
    const shifted = tampered(bundle, (d) => {
      const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'))
      m.timeZone = zone
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(m))
    })
    const fresh = tempHome()
    stageBundle(shifted, fresh, { takeover: false, replace: false })
    const moved = await install(fresh)
    expect(await moved.client.call('panel.pause', { paused: false })).toEqual({ paused: true })
    expect(moved.kernel.gateway.paused).toBe(true)
    const note = (await moved.client.call('panel.state', {})).health.find(h => h.kind === 'machine')?.text
    expect(note).toContain(`Not resumed: this state keeps time in ${zone} and this process runs in ${processTimeZone()}. Add TZ=${zone} to the service's environment and restart`)
  }, 60_000)
})

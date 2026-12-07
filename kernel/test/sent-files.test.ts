import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { type DaemonPaths, handsPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { pruneOlder, unchangedSent } from '../src/tickets/sent-files.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
afterEach(async () => {
  for (const k of running.splice(0)) await k.stop()
})

async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function read<T>(paths: DaemonPaths, sql: string, ...params: Array<string | number>): T[] {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/** A file saved where it would land: a chat attachment under `received/`, or an app upload under `attachments/`. */
function saved(dir: string, name: string, text: string): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, text)
  return path
}

async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let at = new Date(2026, 10, 14, 10, 0).getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50, now: () => new Date(at) })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  onTestFinished(() => client.close())
  const send = async (from: string, text: string, files?: Parameters<FakeAdapter['receive']>[0]['files']) => {
    const id = adapter.receive({ from, text, ...files ? { files } : {} })
    at += 60_000
    await eventually(() => read(paths, 'SELECT 1 FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?', `m-${id}`).length === 1)
    return read<{ trigger_id: string, files: string | null }>(paths, 'SELECT t.trigger_id, e.files FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?', `m-${id}`)[0]!
  }
  return { paths, kernel, client, send }
}

const workOf = (paths: DaemonPaths, ticketId: string) => join(handsPaths(paths.handsRoot).ticketsDir, ticketId, 'work')

describe('files sent with a request reach the work', () => {
  it('a chat file is kept only from the received folder, is listed to the Desk, goes with the owner\'s Ticket and lands in its work folder once', async () => {
    const { paths, kernel, client, send } = await boot()
    const report = saved(join(paths.receivedDir, 'fake-1'), 'report.csv', 'a,b\n1,2\n')
    const elsewhere = saved(mkdtempSync(join(tmpdir(), 'daemon-elsewhere-')), 'secrets.txt', 'x')
    onTestFinished(() => rmSync(join(elsewhere, '..'), { recursive: true, force: true }))

    const request = await send('eli', 'Sum column b of this file.', [
      { name: 'report.csv', bytes: 8, mediaType: 'text/csv', path: report },
      { name: 'secrets.txt', bytes: 1, path: elsewhere },
      { name: 'huge.zip', bytes: 90_000_000, note: 'not saved: larger than 25 MB' },
    ])
    // An adapter never names a path outside received/; one that did is kept as "not saved".
    expect(JSON.parse(request.files!)).toEqual([
      { name: 'report.csv', bytes: 8, mediaType: 'text/csv', path: report },
      { name: 'secrets.txt', bytes: 1, note: 'not saved' },
      { name: 'huge.zip', bytes: 90_000_000, note: 'not saved: larger than 25 MB' },
    ])
    const [trigger] = kernel.gateway.hostLink.claim(10, 60).filter(t => t.triggerId === request.trigger_id)
    expect(trigger!.files.map(f => f.path ?? f.note)).toEqual([report, 'not saved', 'not saved: larger than 25 MB'])

    const base = { triggerId: request.trigger_id, class: 'quick' as const, title: 'Sum column b', scope: 'Read the sent file and sum column b.', criteria: [{ text: 'The sum is reported' }] }
    await expect(client.call('tickets.create', { ...base, files: [elsewhere] })).rejects.toThrow(/was not sent in a chat or uploaded in the app/)
    await expect(client.call('tickets.create', { ...base, files: [join(paths.osHome, 'os.db')] })).rejects.toThrow(/was not sent in a chat or uploaded in the app/)
    const { ticketId } = await client.call('tickets.create', { ...base, files: [report] })
    const { inbox } = await client.call('tickets.get', { ticketId })
    expect(inbox.map(n => n.text)).toContain('The requester sent this file with the request; it is in your working folder: report.csv (8 B).')

    // Before its first leg, the relay asks for the files once the hands daemon made the folder.
    mkdirSync(workOf(paths, ticketId), { recursive: true })
    expect(await client.call('tickets.placeSent', { ticketId })).toEqual({ placed: 1 })
    expect(readFileSync(join(workOf(paths, ticketId), 'report.csv'), 'utf8')).toBe('a,b\n1,2\n')
    expect(await client.call('tickets.placeSent', { ticketId })).toEqual({ placed: 0 })
    expect(existsSync(join(paths.osHome, 'sent', ticketId))).toBe(false)
    // The result zip leaves the sent file out while the work has not changed it.
    const placedFile = join(workOf(paths, ticketId), 'report.csv')
    const unchanged = unchangedSent(join(paths.osHome, 'sent'), ticketId)
    expect([unchanged('report.csv', placedFile), unchanged('other.csv', placedFile)]).toEqual([true, false])
    writeFileSync(placedFile, 'a,b\n1,2\n3,4\n')
    expect(unchanged('report.csv', placedFile)).toBe(false)
  })

  it('only the owner hands files to work', async () => {
    const { paths, kernel, client, send } = await boot()
    // A trusted person: paired by the owner.
    await send('eli', 'hello')
    await send('sam', 'hi')
    const code = read<{ code: string }>(paths, 'SELECT code FROM pairing_codes')[0]!.code
    expect(kernel.gateway.identity.pair(code, 'fake:eli', 'Sam').ok).toBe(true)
    const file = saved(join(paths.receivedDir, 'fake-2'), 'notes.md', '# notes')
    const request = await send('sam', 'Tidy these notes.', [{ name: 'notes.md', bytes: 7, path: file }])
    await expect(client.call('tickets.create', {
      triggerId: request.trigger_id, class: 'quick', title: 'Tidy notes', scope: 'Tidy the sent notes file.', criteria: [{ text: 'Tidied' }], files: [file],
    })).rejects.toThrow(/only the owner can hand files to work/)
  })

  it('daemon_work from the app: a Ticket for the owner, delivered to their chat with daemon, with a file uploaded in the app; a retry is refused', async () => {
    const { paths, kernel, client, send } = await boot()
    const upload = saved(join(paths.dshHome, 'attachments', 'v1', 'files', 'ab', 'ab12'), 'plan.md', '# plan')
    const work = { requestId: '0a1b2c3d-0000-4000-8000-000000000001', class: 'task' as const, title: 'Turn the plan into tasks', scope: 'Read plan.md and write tasks.md next to it.', criteria: ['tasks.md lists every step of the plan'], files: [upload] }
    await expect(client.call('tickets.createFromApp', work)).rejects.toThrow(/no chat with you yet/)

    await send('eli', 'hello')
    const made = await client.call('tickets.createFromApp', work)
    expect(made.delivery).toBe(kernel.gateway.ownerHomeThread())
    const view = kernel.gateway.tickets.view(made.ticketId)
    expect(view).toMatchObject({ class: 'task', title: 'Turn the plan into tasks', requester: { kind: 'person' }, mandate: { strength: 'explicit', scope: work.scope } })
    expect(view.criteria).toEqual([{ text: 'tasks.md lists every step of the plan', quote: null }])
    expect(existsSync(join(paths.osHome, 'sent', made.ticketId, 'plan.md'))).toBe(true)
    await expect(client.call('tickets.createFromApp', work)).rejects.toThrow(/already has a Ticket/)

    const machines = await client.call('console.machines', {})
    expect(machines).toMatchObject({ roots: [], keptDays: 30 })
    expect(machines.machines).toEqual([expect.objectContaining({ local: true, linked: true, state: 'this machine', folders: [] })])
    // A root from another machine (a laptop path after the brain moved) is not shown as usable here.
    const here = mkdtempSync(join(tmpdir(), 'daemon-root-'))
    onTestFinished(() => rmSync(here, { recursive: true, force: true }))
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, attachRoots: [here, join(here, 'not-on-this-machine')] } }, author: 'test', reason: 'roots' })
    expect((await client.call('console.machines', {})).roots).toEqual([here])
  })

  it('sent and received files older than the keep time are pruned', () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-prune-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    saved(join(dir, 'old'), 'a.txt', 'a')
    saved(join(dir, 'new'), 'b.txt', 'b')
    const now = new Date('2026-11-14T10:00:00Z')
    const old = new Date('2026-10-01T10:00:00Z')
    utimesSync(join(dir, 'old'), old, old)
    expect(pruneOlder(dir, 30, now)).toBe(1)
    expect(existsSync(join(dir, 'old'))).toBe(false)
    expect(existsSync(join(dir, 'new', 'b.txt'))).toBe(true)
    expect(pruneOlder(join(dir, 'missing'), 30, now)).toBe(0)
  })
})

import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { deriveStage } from '../src/tickets/stage.ts'
import { BootAuditCheck, auditAlert } from '../src/watches/self-audit.ts'
import { latestTripwire, requestTripwire, tripwireFailures } from '../src/watches/tripwire.ts'
import { tempHome } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return port
}

async function boot(paths: DaemonPaths, options: Partial<Parameters<typeof startKernel>[0]> = {}) {
  const kernel: RunningKernel = await startKernel({ paths, tickMs: 50, ...options })
  cleanups.push(() => kernel.stop())
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  return { kernel, client }
}

/** A second connection for planting rows the way a relay or a probe would leave them. */
function writer(paths: DaemonPaths): DatabaseSync {
  const db = new DatabaseSync(paths.dbPath)
  cleanups.push(() => db.close())
  return db
}

function viaProxy(proxyUrl: string, user: string, token: string, url: string): Promise<number> {
  const proxy = new URL(proxyUrl)
  return new Promise((resolve, reject) => {
    const req = request({ host: proxy.hostname, port: proxy.port, method: 'GET', path: url, headers: { 'proxy-authorization': `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` } }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('fixed loopback ports', () => {
  it('the proxy and the baton RPC listen on the ports install.yaml names', async () => {
    const paths = tempHome()
    const [proxy, baton, broker] = [await freePort(), await freePort(), await freePort()]
    mkdirSync(paths.osHome, { recursive: true })
    writeFileSync(paths.installYaml, `role: brain\nbrain:\n  ports: { proxy: ${proxy}, baton: ${baton}, broker: ${broker} }\n`)
    const { client } = await boot(paths)
    const endpoints = await client.call('hands.endpoints', {})
    expect(new URL(endpoints.proxyUrl).port).toBe(String(proxy))
    expect(new URL(endpoints.batonUrl).port).toBe(String(baton))
  })
})

describe('a watch run\'s proxy credential', () => {
  it('a job that names hosts gets a bearer reaching only them; other jobs get none', async () => {
    const target = createServer((_req, res) => res.end('ok'))
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => target.close(() => resolve())))
    const port = (target.address() as AddressInfo).port
    const other = await freePort()

    const paths = tempHome()
    const { client } = await boot(paths)
    const db = writer(paths)
    const now = new Date().toISOString()
    const insert = db.prepare("INSERT INTO watch_jobs (job_id, watch_id, request, state, created_at) VALUES (?, 'self-grant', ?, 'queued', ?)")
    insert.run('j1', JSON.stringify({ site: 'machine', cwd: paths.osHome, command: 'npm audit --json', timeoutSeconds: 60, egress: [`127.0.0.1:${port}`] }), now)
    insert.run('j2', JSON.stringify({ site: 'machine', cwd: paths.osHome, command: 'git status', timeoutSeconds: 60 }), now)

    const { jobs } = await client.call('watches.claim', { max: 8 })
    const audit = jobs.find(j => j.jobId === 'j1') as { proxyToken?: string }
    expect(audit.proxyToken).toMatch(/^[\w-]{43}$/)
    expect('proxyToken' in jobs.find(j => j.jobId === 'j2')!).toBe(false)

    const { proxyUrl } = await client.call('hands.endpoints', {})
    expect(await viaProxy(proxyUrl, 'watch-self-grant', audit.proxyToken!, `http://127.0.0.1:${port}/left-pad`)).toBe(200)
    expect(await viaProxy(proxyUrl, 'watch-self-grant', audit.proxyToken!, `http://127.0.0.1:${other}/`)).toBe(403)
    expect(await viaProxy(proxyUrl, 'watch-self-grant', 'not-a-bearer', `http://127.0.0.1:${port}/`)).toBe(407)
    const ro = openReadOnly(paths.dbPath)
    try {
      const reasons = ro.prepare('SELECT ticket_id, reason FROM egress_log ORDER BY seq').all()
      expect(reasons.slice(0, 2)).toEqual([{ ticket_id: null, reason: 'watch self-grant: allowed' }, { ticket_id: null, reason: `watch self-grant: 127.0.0.1:${other} is not on the allowlist` }])
    } finally {
      ro.close()
    }
  })
})

describe('the egress tripwire', () => {
  it('runs as a probe job on this machine, and its answer is kept and judged', async () => {
    const paths = tempHome()
    const { client } = await boot(paths)
    const db = writer(paths)
    const machine = String(db.prepare("SELECT site_id FROM sites WHERE kind = 'machine'").get()!.site_id)
    requestTripwire(db, machine, 47811, new Date())
    requestTripwire(db, machine, 47811, new Date())
    const probes = (await client.call('probes.claim', { max: 8 })).probes.filter(p => p.kind === 'egress')
    expect(probes).toEqual([{ jobId: expect.any(String), site: expect.any(String), kind: 'egress', proxyPort: 47811 }])
    await client.call('probes.complete', { jobId: probes[0]!.jobId, egress: { direct: 'open', dns: 'blocked', proxy: 'up' } })
    const ro = openReadOnly(paths.dbPath)
    try {
      expect(tripwireFailures(latestTripwire(ro)!)).toEqual(['the worker principal reached an outside address directly'])
    } finally {
      ro.close()
    }
  })

  it('a hook that throws keeps the verdict, and an answer that is not JSON is "unknown": never an unhandled rejection that ends the kernel', async () => {
    const thrown = new BootAuditCheck(async () => JSON.stringify({ designed: true, installed: true, ok: false, failures: ['x'] }), () => new Date(), {
      afterRun: () => { throw new Error('the alert was refused: alert has 74 words; the cap is 60') },
    })
    thrown.measure()
    await eventually(() => 'value' in thrown.measure())
    expect(thrown.measure()).toEqual({ value: { ok: false, detail: 'x' } })
    expect(thrown.blocks(false)).toBe(true)
    const garbled = new BootAuditCheck(async () => '{"designed": tru', () => new Date())
    garbled.measure()
    await eventually(() => 'unknown' in garbled.measure() && /could not be read/.test(String((garbled.measure() as { unknown: string }).unknown)))
  })

  it('the kernel cuts the boot audit\'s alert to the alert word cap', () => {
    const failures = Array.from({ length: 3 }, (_, i) => `dsh-hands is in groups other than its own (${Array.from({ length: 12 }, (_, j) => `group${i}${j}`).join(', ')})`)
    expect(auditAlert(failures, 60).split(/\s+/).length).toBeLessThanOrEqual(60)
    expect(auditAlert(['/var/lib/dsh-hands is missing'], 60)).toBe('The hands boot audit failed, so work on this machine waits: /var/lib/dsh-hands is missing')
  })

  it('a tripped wire fails the boot-audit self-watch even when the static half passes; never the reverse', async () => {
    let tripped: string[] = []
    const ran: string[] = []
    const check = new BootAuditCheck(async () => JSON.stringify({ designed: true, installed: true, ok: true, failures: [] }), () => new Date(), {
      afterRun: () => ran.push('tripwire requested'),
      tripwire: () => tripped,
    })
    check.measure()
    await eventually(() => ran.length === 1)
    expect(check.measure()).toEqual({ value: { ok: true, detail: 'pass' } })
    tripped = ['the worker principal resolved a host name itself']
    expect(check.measure()).toEqual({ value: { ok: false, detail: 'the worker principal resolved a host name itself' } })
  })
})

describe('hands.requireAudit', () => {
  it('blocks: a failing audit always; a missing principal or no answer only when required', async () => {
    const answer = (a: object) => new BootAuditCheck(async () => JSON.stringify(a), () => new Date())
    const settle = async (c: BootAuditCheck) => {
      c.measure()
      await new Promise(resolve => setTimeout(resolve, 10))
      return c
    }
    expect(answer({ installed: true, ok: true }).blocks(true)).toBe(true)
    expect((await settle(answer({ designed: true, installed: true, ok: true }))).blocks(true)).toBe(false)
    expect((await settle(answer({ designed: true, installed: true, ok: false, failures: ['x'] }))).blocks(false)).toBe(true)
    expect((await settle(answer({ designed: true, installed: false, ok: false }))).blocks(false)).toBe(false)
    expect((await settle(answer({ designed: true, installed: false, ok: false }))).blocks(true)).toBe(true)
    expect((await settle(answer({ designed: false }))).blocks(true)).toBe(false)
    expect(deriveStage({ events: [], reports: [], legRunning: false, openQuestion: false, checking: false, maxRestarts: 3, siteAudit: true } as never)).toEqual({ stage: 'parked', reason: 'site-audit' })
  })

  it('a Ticket on this machine waits as site-audit while the principal is required and missing, and is queued once it is not required', async () => {
    const paths = tempHome()
    mkdirSync(paths.osHome, { recursive: true })
    writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
    const cli = join(paths.dshHome, 'fake-audit.mjs')
    writeFileSync(cli, "console.log(JSON.stringify({ designed: true, installed: false, ok: false, failures: ['the account dsh-hands does not exist'] }))\n")
    const adapter = new FakeAdapter()
    const { client } = await boot(paths, { adapters: [adapter], bootAudit: { cli } })
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, hands: { requireAudit: true } }, author: 'test', reason: 'require the audit' })
    adapter.receive({ from: 'eli', text: 'Please update the lockfile in my side project.' })
    const ro = () => openReadOnly(paths.dbPath)
    let triggerId = ''
    await eventually(() => {
      const db = ro()
      try {
        triggerId = String(db.prepare("SELECT trigger_id FROM triggers WHERE gate_result = 'explicit'").get()?.trigger_id ?? '')
      } finally {
        db.close()
      }
      return triggerId !== ''
    })
    const { ticketId } = await client.call('tickets.create', { triggerId, class: 'quick', title: 'Update the lockfile', scope: 'Run the package manager.', criteria: [{ text: 'Lockfile updated' }] })
    const stage = async () => (await client.call('tickets.get', { ticketId })).ticket
    await eventually(async () => (await stage()).reason === 'site-audit')
    expect((await stage()).stage).toBe('parked')
    await client.call('policy.propose', { policy: { ...policy, hands: { requireAudit: false } }, author: 'test', reason: 'audit not required' })
    await eventually(async () => (await stage()).stage === 'queued')
  })
})

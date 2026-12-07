import { KernelClient, openReadOnly } from '@daemon/core'
import { rateLimits } from '@daemon/broker'
import { afterEach, describe, expect, it } from 'vitest'
import { BrokerScales, recordReading } from '../src/budget/broker-scales.ts'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { DEFAULT_POLICY } from '../src/policy/defaults.ts'
import { recordQuotaScales } from '../src/quota.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { measureSelf } from '../src/watches/self.ts'
import { tempHome } from './helpers.ts'

const running: Array<{ kernel: RunningKernel, client: KernelClient }> = []
afterEach(async () => {
  for (const { kernel, client } of running.splice(0)) {
    client.close()
    await kernel.stop()
  }
})

const MODEL = 'gpt-6.1-terra'

function store() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  return { db, ledger: new Ledger(db) }
}

describe('quota on a brain with no Codex CLI logs', () => {
  it('reads the provider\'s x-codex-primary-* headers, and nothing when one is missing or out of range', () => {
    const h = (pairs: Record<string, string>) => new Headers(pairs)
    expect(rateLimits(h({ 'x-codex-primary-used-percent': '12.5', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': '1704069000' })))
      .toEqual({ primaryPct: 12.5, windowMinutes: 300, resetAt: 1704069000 })
    expect(rateLimits(h({ 'x-codex-primary-used-percent': '12.5', 'x-codex-primary-window-minutes': '300' }))).toBeNull()
    expect(rateLimits(h({ 'x-codex-primary-used-percent': '140', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': '1' }))).toBeNull()
    expect(rateLimits(h({}))).toBeNull()
  })

  it('a day of readings yields a broker scale; a day the Codex logs already scaled keeps its own', () => {
    const { db, ledger } = store()
    const scales = new BrokerScales({ db, ledger, prices: () => DEFAULT_POLICY.models })
    // Ten requests of 1M input each, the window rising 0.5 points per request, on two days.
    for (const day of ['2026-11-09', '2026-11-10']) {
      for (let i = 0; i < 10; i++) {
        recordReading(db, { requestId: `${day}-${i}`, model: MODEL, input: 1_000_000, cached: 0, output: 10_000, limits: { primaryPct: 10 + i * 0.5, windowMinutes: 300, resetAt: 1_800_000_000 } }, new Date(`${day}T10:${String(i * 2).padStart(2, '0')}:00Z`))
      }
    }
    recordQuotaScales(db, ledger, [{ day: '2026-11-09', model: null, scale: 0.1, credits: 100, primaryPct: 10 }], new Date())
    expect(scales.learn(new Date('2026-11-11T00:00:00Z'))).toBeGreaterThan(0)
    const rows = db.prepare("SELECT day, source, scale FROM quota_scale WHERE model = '*' ORDER BY day").all() as Array<{ day: string, source: string, scale: number }>
    expect(rows.map(r => [r.day, r.source])).toEqual([['2026-11-09', 'codex-log'], ['2026-11-10', 'broker']])
    expect(rows[0]!.scale).toBe(0.1)
    expect(rows[1]!.scale).toBeGreaterThan(0)
  })

  it('the kernel keeps the broker\'s readings, and the grant self-watch fails on a refused sign-in and recovers', async () => {
    const paths = tempHome()
    const kernel = await startKernel({ paths, tickMs: 50 })
    const client = await KernelClient.connectTo(paths)
    running.push({ kernel, client })
    await client.call('budget.record', { requestId: 'r1', role: 'worker', model: MODEL, input: 1000, cached: 0, output: 10, source: 'broker', limits: { primaryPct: 3, windowMinutes: 300, resetAt: 1_800_000_000 } })
    const db = openReadOnly(paths.dbPath)
    try {
      expect(db.prepare('SELECT primary_pct, window_minutes FROM quota_readings').all()).toEqual([{ primary_pct: 3, window_minutes: 300 }])
    } finally {
      db.close()
    }
    const grant = () => {
      const ro = openReadOnly(paths.dbPath)
      try {
        return measureSelf('grant', { db: ro, osHome: paths.osHome, dbPath: paths.dbPath, now: () => new Date(), minGb: () => 1, clockLive: () => true, adapters: () => [], startedAt: new Date() })
      } finally {
        ro.close()
      }
    }
    expect(grant()).toEqual({ value: { ok: true, detail: 'no refused model request' } })
    await client.call('broker.upstream', { status: 401 })
    expect(grant()).toMatchObject({ value: { ok: false, detail: expect.stringContaining('HTTP 401') } })
    await client.call('broker.upstream', { status: 200 })
    expect(grant()).toMatchObject({ value: { ok: true } })
  })
})

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { BootAuditCheck, judgeAudit } from '../src/watches/self-audit.ts'
import { measureHost, measureQuota } from '../src/watches/self-host.ts'
import { SELF_WATCHES } from '../src/watches/self.ts'
import { tempHome } from './helpers.ts'

const NOW = new Date('2026-11-10T12:00:00Z')

describe('self-watches host, quota-health and boot-audit', () => {
  it('are built in beside the first five', () => {
    expect(SELF_WATCHES.map(s => s.id)).toEqual(['self-adapters', 'self-outbox', 'self-clock', 'self-storage', 'self-backup', 'self-host', 'self-quota-health', 'self-boot-audit', 'self-grant'])
  })

  it('host: fails at the threshold of restarts in 24 hours, or when the supervisor gave up', () => {
    const dir = tempHome().supervisorDir
    expect(measureHost(dir, 5, NOW)).toEqual({ value: { ok: true, detail: 'not run by the supervisor' } })
    mkdirSync(dir, { recursive: true })
    const write = (host: unknown) => writeFileSync(join(dir, 'state.json'), JSON.stringify({ host }))
    const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()
    write({ state: 'running', restartedAt: [hoursAgo(30), hoursAgo(5), hoursAgo(4), hoursAgo(3), hoursAgo(2)] })
    expect(measureHost(dir, 5, NOW)).toEqual({ value: { ok: true, detail: '4 restarts in the last 24 hours' } })
    write({ state: 'running', restartedAt: [hoursAgo(6), hoursAgo(5), hoursAgo(4), hoursAgo(3), hoursAgo(2)] })
    expect(measureHost(dir, 5, NOW)).toEqual({ value: { ok: false, detail: '5 restarts in the last 24 hours' } })
    write({ state: 'failed', recentRestarts: 5, restartedAt: [] })
    expect(measureHost(dir, 5, NOW)).toMatchObject({ value: { ok: false } })
  })

  it('quota-health: weekly-% unknown without a fresh scale, the learner failing, or none on this install', () => {
    const paths = tempHome()
    mkdirSync(paths.osHome, { recursive: true })
    const db = openWriter(paths.dbPath)
    migrate(db, loadMigrations())
    const ledger = new Ledger(db)
    const booted = new Date(NOW.getTime() - 2 * 3_600_000)
    expect(measureQuota(db, false, 7, NOW, booted)).toEqual({ value: { ok: true, detail: 'no quota learner on this install' } })
    expect(measureQuota(db, true, 7, NOW, NOW)).toEqual({ value: { ok: true, detail: 'learning the first scale' } })
    expect(measureQuota(db, true, 7, NOW, booted)).toEqual({ value: { ok: false, detail: 'no quota scale learned: weekly-% is unknown' } })
    const scale = (day: string) => db.prepare("INSERT INTO quota_scale (day, model, scale, credits, primary_pct, computed_at) VALUES (?, '*', 1, 1, 1, 'x')").run(day)
    scale('2026-10-20')
    ledger.append({ kind: 'quota.scales', actor: 'budget', data: { stored: 1 } })
    expect(measureQuota(db, true, 7, NOW, booted)).toEqual({ value: { ok: false, detail: 'the newest quota scale is from 2026-10-20 (21 days old): weekly-% rests on a stale scale' } })
    scale('2026-11-09')
    expect(measureQuota(db, true, 7, NOW, booted)).toEqual({ value: { ok: true, detail: 'newest scale 2026-11-09' } })
    ledger.append({ kind: 'quota.failed', actor: 'budget', data: { error: 'no Codex logs' } })
    expect(measureQuota(db, true, 7, NOW, booted)).toEqual({ value: { ok: false, detail: 'the quota learner failed: no Codex logs' } })
    db.close()
  })

  it('boot-audit: a failing audit fails; no principal installed or none designed says so; runs at most every six hours', async () => {
    expect(judgeAudit({ installed: true, ok: false, failures: ['dsh-hands can read C:\\Users\\eli\\.dsh'] })).toEqual({ value: { ok: false, detail: 'dsh-hands can read C:\\Users\\eli\\.dsh' } })
    expect(judgeAudit({ installed: false, ok: false, failures: ['account missing'] })).toMatchObject({ value: { ok: true } })
    expect(judgeAudit({ designed: false })).toEqual({ value: { ok: true, detail: 'no worker principal designed on this platform yet' } })
    expect(judgeAudit({ installed: true, ok: true, failures: [] })).toEqual({ value: { ok: true, detail: 'pass' } })
    let at = NOW.getTime()
    let runs = 0
    const check = new BootAuditCheck(async () => {
      runs++
      return JSON.stringify({ installed: true, ok: runs > 1, failures: ['PATH changed since the install'] })
    }, () => new Date(at))
    expect(check.measure()).toEqual({ unknown: 'the boot audit has not run yet' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(check.measure()).toEqual({ value: { ok: false, detail: 'PATH changed since the install' } })
    at += 5 * 3_600_000
    check.measure()
    expect(runs).toBe(1)
    at += 3_600_000
    check.measure()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(runs).toBe(2)
    expect(check.measure()).toEqual({ value: { ok: true, detail: 'pass' } })
  })
})

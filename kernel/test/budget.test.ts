import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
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

/** Learned pooled scales for the week before Monday 9 Nov 2026 (the largest, 0.5, is the admission scale). */
const SCALES = [
  { day: '2026-11-03', model: null, scale: 0.4, credits: 300, primaryPct: 120 },
  { day: '2026-11-05', model: null, scale: 0.5, credits: 200, primaryPct: 100 },
  { day: '2026-11-06', model: null, scale: 0.45, credits: 400, primaryPct: 180 },
]

/** One worker step on Terra: 50k input, 10k of it cached, 1k output. */
const STEP = { input: 50_000, cached: 10_000, output: 1_000 }
// credits = 40k × 25 + 10k × 1.25 + 1k × 125 per M = 1.1375; weekly-% = 1.1375 × 0.5 × 0.156
const STEP_PCT = 1.1375 * 0.5 * 0.156

async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const at = new Date(2026, 10, 9, 10, 0).getTime()
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50, now: () => new Date(at) })
  running.push(kernel)
  const client = await KernelClient.connectTo(paths)
  await client.call('quota.recordScales', { scales: SCALES })

  const id = adapter.receive({ from: 'eli', text: 'Please refactor the parser module in my side project.' })
  await eventually(() => read(paths, 'SELECT 1 FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?', `m-${id}`).length === 1)
  const triggerId = read<{ trigger_id: string }>(paths, 'SELECT trigger_id FROM triggers')[0]!.trigger_id
  return { paths, kernel, client, triggerId }
}

describe('budget meter', () => {
  it('converts usage to weekly-% with the conservative scale, idempotently per request', async () => {
    const { kernel, client } = await boot()
    try {
      expect(kernel.budget.admissionScale()).toEqual({ scale: 0.5, stale: false, throughDay: '2026-11-06' })
      const { weeklyPct } = await client.call('budget.record', { requestId: 'r1', role: 'desk', model: 'gpt-6.1-terra', source: 'desk', ...STEP })
      expect(weeklyPct).toBeCloseTo(STEP_PCT, 10)
      expect((await client.call('budget.record', { requestId: 'r1', role: 'desk', model: 'gpt-6.1-terra', source: 'desk', ...STEP })).weeklyPct).toBeNull()
      // No published price: metered by tokens only.
      expect((await client.call('budget.record', { requestId: 'r2', role: 'desk', model: 'gpt-5.5', source: 'desk', ...STEP })).weeklyPct).toBeNull()
      const status = await client.call('budget.status', {})
      expect(status.today.pct).toBeCloseTo(STEP_PCT, 10)
      expect(status.today.byRole.desk).toMatchObject({ input: 100_000, cached: 20_000, output: 2_000 })
      expect(status.dailyCapPct).toBeNull()
    } finally {
      client.close()
    }
  })

  it('a Ticket capped at 0.5 weekly-% in a loop stops within one step of the cap, parks, and alerts once', async () => {
    const { paths, kernel, client, triggerId } = await boot()
    try {
      const { ticketId } = await client.call('tickets.create', {
        triggerId, class: 'task', title: 'Refactor the parser', scope: 'Refactor the parser module; keep the tests green.',
        criteria: [{ text: 'Tests pass' }], budgetPct: 0.5,
      })
      let steps = 0
      for (let i = 0; i < 50; i++) {
        const admission = await client.call('budget.admit', { ticketId, role: 'worker', model: 'gpt-6.1-terra', estimate: STEP })
        if (!admission.ok) {
          expect(admission.reason).toBe('budget-pct')
          break
        }
        await client.call('budget.record', { requestId: `step-${i}`, ticketId, role: 'worker', model: 'gpt-6.1-terra', source: 'broker', ...STEP })
        steps++
      }
      const spent = kernel.budget.ticketSpent(ticketId).pct
      expect(steps).toBe(Math.floor(0.5 / STEP_PCT))
      expect(spent).toBeLessThanOrEqual(0.5)
      expect(0.5 - spent).toBeLessThan(STEP_PCT)
      expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'parked', reason: 'budget-pct' })

      // Retries stay refused and never alert again.
      for (let i = 0; i < 3; i++) expect((await client.call('budget.admit', { ticketId, role: 'worker', model: 'gpt-6.1-terra', estimate: STEP })).ok).toBe(false)
      const alerts = read<{ text: string }>(paths, "SELECT text FROM outbox_items WHERE purpose = 'alert'")
      expect(alerts).toHaveLength(1)
      expect(alerts[0]!.text).toMatch(/^Paused "Refactor the parser": it reached its budget of 0.5 weekly-%/)
    } finally {
      client.close()
    }
  })

  it('admission calibrates the broker\'s body-size guess from the Ticket\'s own steps, so a small cap is spent down, not refused at once', async () => {
    const { kernel, client, triggerId } = await boot()
    try {
      const { ticketId } = await client.call('tickets.create', {
        triggerId, class: 'task', title: 'Write forty files', scope: 'Write forty small files, one tool call each.', criteria: [{ text: 'Files written' }], budgetPct: 0.03,
      })
      // What the broker sends (whole body as uncached input, a 1024-token answer) and what the live
      // run then measured: a cold first step, then ~98% cached steps with short tool-call outputs.
      const guess = { input: 9000, cached: 0, output: 1024 }
      const usage = (i: number) => i === 0 ? { input: 5500, cached: 0, output: 15 } : { input: 5500 + i * 100, cached: 5376 + i * 100, output: 98 }
      let steps = 0
      for (let i = 0; i < 60; i++) {
        const admission = await client.call('budget.admit', { ticketId, role: 'worker', model: 'gpt-6.1-terra', estimate: guess })
        if (!admission.ok) break
        await client.call('budget.record', { requestId: `cal-${i}`, ticketId, role: 'worker', model: 'gpt-6.1-terra', source: 'broker', estimatedInput: guess.input, ...usage(i) })
        steps++
      }
      const spent = kernel.budget.ticketSpent(ticketId).pct
      // Uncalibrated, the second guess (≈0.020) would pass the cap after the cold first step (≈0.011),
      // which is what the live exit run hit: a cold step has nothing cached to learn a share from.
      expect(steps).toBeGreaterThan(5)
      expect(spent).toBeLessThanOrEqual(0.03)
      expect(0.03 - spent).toBeLessThan(0.006)
      expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'parked', reason: 'budget-pct' })
    } finally {
      client.close()
    }
  })

  it('a capped Ticket on a model with no price is refused rather than run unmeasured; an uncapped one runs', async () => {
    const { kernel, client, triggerId } = await boot()
    try {
      const { ticketId } = await client.call('tickets.create', {
        triggerId, class: 'quick', title: 'Refactor the parser', scope: 'Refactor the parser module; keep the tests green.', criteria: [{ text: 'Tests pass' }], budgetPct: 1,
      })
      expect(await client.call('budget.admit', { ticketId, role: 'worker', model: 'gpt-5.5', estimate: STEP })).toMatchObject({ ok: false, reason: 'no-scale' })
      expect(kernel.gateway.tickets.view(ticketId).reason).toBe('budget-no-scale')
      expect(await client.call('budget.admit', { role: 'worker', model: 'gpt-5.5', estimate: STEP })).toEqual({ ok: true, remainingPct: null })
    } finally {
      client.close()
    }
  })

  it('the daily cap pauses background roles and never the Desk', async () => {
    const { paths, kernel, client } = await boot()
    try {
      const { policy } = await client.call('policy.current', {})
      await client.call('policy.propose', { policy: { ...policy, caps: { ...policy.caps, dailyGlobalPct: 0.2 } }, author: 'test', reason: 'daily cap' })
      await client.call('budget.record', { requestId: 'w1', role: 'worker', model: 'gpt-6.1-terra', source: 'broker', ...STEP })
      expect(await client.call('budget.admit', { role: 'worker', model: 'gpt-6.1-terra', estimate: STEP })).toMatchObject({ ok: true })
      await client.call('budget.record', { requestId: 'w2', role: 'worker', model: 'gpt-6.1-terra', source: 'broker', ...STEP })
      expect(await client.call('budget.admit', { role: 'worker', model: 'gpt-6.1-terra', estimate: STEP })).toMatchObject({ ok: false, reason: 'daily-pct' })
      expect(await client.call('budget.admit', { role: 'desk', model: 'gpt-6.1-terra', estimate: STEP })).toMatchObject({ ok: true })
      expect(await client.call('budget.admit', { role: 'memory', model: 'gpt-6.1-terra', estimate: STEP })).toMatchObject({ ok: false })
      expect(read(paths, "SELECT 1 FROM outbox_items WHERE purpose = 'alert'")).toHaveLength(1)
      expect(kernel.budget.daySpent().pct).toBeCloseTo(2 * STEP_PCT, 10)
    } finally {
      client.close()
    }
  })
})

describe('formatPct', () => {
  it('never shows a real spend as 0.00', async () => {
    const { formatPct } = await import('../src/budget/meter.ts')
    expect([0, 0.0042, 0.019, 0.5, 1.234].map(formatPct)).toEqual(['0.00', '0.0042', '0.02', '0.50', '1.23'])
  })
})

describe('quota learner on the kernel clock (G1 decision (a))', () => {
  it('learns at boot from the Codex logs, stores what the quota unit computes, and runs once per local day', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { dailyScales, defaultCodexLogRoots, readCodexEvents, soloIncrements } = await import('@daemon/budget')
    const codexHome = mkdtempSync(join(tmpdir(), 'daemon-codex-'))
    try {
      const dir = join(codexHome, '.codex', 'sessions', '2026', '11', '07')
      mkdirSync(dir, { recursive: true })
      const lines = [JSON.stringify({ timestamp: '2026-11-07T09:00:00Z', type: 'turn_context', payload: { model: 'gpt-6.1-terra' } })]
      for (let i = 1; i <= 40; i++) {
        lines.push(JSON.stringify({
          timestamp: new Date(Date.parse('2026-11-07T09:00:00Z') + i * 60_000).toISOString(), type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: i * 100_000, cached_input_tokens: i * 60_000, output_tokens: i * 2_000 } },
            rate_limits: { primary: { used_percent: i * 0.5, window_minutes: 300, resets_at: 1_800_000_000 }, plan_type: 'plus' },
          },
        }))
      }
      writeFileSync(join(dir, 'rollout-a.jsonl'), lines.join('\n'))

      const paths = tempHome()
      mkdirSync(paths.osHome, { recursive: true })
      writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
      let at = new Date(2026, 10, 9, 10, 0).getTime()
      const kernel = await startKernel({ paths, tickMs: 20, now: () => new Date(at), quotaLearner: { codexHome } })
      running.push(kernel)
      const learned = () => read<{ data: string }>(paths, "SELECT data FROM ledger WHERE kind IN ('quota.scales', 'quota.failed') ORDER BY seq")
      await eventually(() => learned().length === 1)
      const { policy } = kernel.gateway.tickets['policy'].current()
      const expected = dailyScales(soloIncrements(await readCodexEvents(defaultCodexLogRoots(codexHome)), policy.models))
      expect(expected.length).toBeGreaterThan(0)
      expect(JSON.parse(learned()[0]!.data)).toEqual({ stored: expected.length, source: 'codex-log' })
      expect(read(paths, 'SELECT day FROM quota_scale')).toHaveLength(expected.length)

      at += 3 * 3_600_000
      await eventually(() => kernel.clock.lastTickAt?.getTime() === at)
      expect(learned()).toHaveLength(1)
      at += 24 * 3_600_000
      await eventually(() => learned().length === 2)
    } finally {
      rmSync(codexHome, { recursive: true, force: true })
    }
  })
})

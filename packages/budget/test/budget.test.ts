import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CodexTokenEvent } from '../src/codex-log.ts'
import { extractObject, readCodexEvents } from '../src/codex-log.ts'
import { credits, weeklyPct } from '../src/credits.ts'
import { type Increment, soloIncrements } from '../src/increments.ts'
import { assessHealth, estimators, prequential } from '../src/prequential.ts'
import { conservativeScale, dailyScales, ownModelScales, pooledScale } from '../src/scale.ts'

const SOL = { uncached: 50, cached: 2.5, output: 250 }
const TERRA = { uncached: 25, cached: 1.25, output: 125 }
const HEALTH = { maxWapePct: 25, maxAbsSignedErrorPct: 20, maxUnderPredictedShare: 1 / 3 }

describe('credits and weekly-%', () => {
  it('prices uncached, cached and output tokens from the published table', () => {
    // 1M input of which 0.8M cached, 0.1M output on Sol: 0.2×50 + 0.8×2.5 + 0.1×250 = 37
    expect(credits({ input: 1e6, cached: 0.8e6, output: 0.1e6 }, SOL)).toBeCloseTo(37)
    expect(credits({ input: 1e6, cached: 0.8e6, output: 0.1e6 }, TERRA)).toBeCloseTo(18.5)
  })

  it('converts credits to weekly-% with the scale and the weekly/5-hour ratio', () => {
    expect(weeklyPct(1000, 0.5, 0.156)).toBeCloseTo(78)
  })
})

describe('Codex log reader', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

  it('extracts balanced objects, ignoring braces inside strings', () => {
    expect(extractObject('{"a":{"s":"}{\\"","n":{"x":1}},"b":2}', 'a')).toBe('{"s":"}{\\"","n":{"x":1}}')
    expect(extractObject('{"b":1}', 'a')).toBeNull()
  })

  it('returns only timestamps, counters, rate-limit fields and the model, never message content', async () => {
    const home = mkdtempSync(join(tmpdir(), 'daemon-codex-'))
    dirs.push(home)
    const dir = join(home, '.codex', 'sessions', '2026', '11', '07')
    mkdirSync(dir, { recursive: true })
    const secret = 'SECRET-CONTENT-123'
    const tokenLine = (ts: string, used: number, input: number) => JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10 }, note: secret },
        rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: 1_800_000_000 }, plan_type: 'plus' },
      },
    })
    writeFileSync(join(dir, 'rollout-a.jsonl'), [
      JSON.stringify({ timestamp: '2026-11-07T00:00:00Z', type: 'turn_context', payload: { model: 'gpt-6.1-sol', user_instructions: secret } }),
      JSON.stringify({ timestamp: '2026-11-07T00:00:01Z', type: 'response_item', payload: { content: secret } }),
      tokenLine('2026-11-07T00:01:00Z', 1, 1000),
      tokenLine('2026-11-07T00:02:00Z', 2, 5000),
    ].join('\n'))
    const events = await readCodexEvents([join(home, '.codex', 'sessions')])
    expect(events).toHaveLength(2)
    expect(events[1]).toEqual({
      file: 0,
      at: Date.parse('2026-11-07T00:02:00Z'),
      model: 'gpt-6.1-sol',
      input: 5000,
      cached: 0,
      output: 10,
      primaryUsedPct: 2,
      primaryResetsAt: 1_800_000_000_000,
      primaryWindowMinutes: 300,
      planType: 'plus',
    })
    expect(JSON.stringify(events)).not.toContain(secret)
  })
})

function event(file: number, minute: number, usedPct: number, inputK: number, model = 'gpt-6.1-sol'): CodexTokenEvent {
  return {
    file,
    at: Date.parse('2026-11-01T00:00:00Z') + minute * 60_000,
    model,
    input: inputK * 1000,
    cached: 0,
    output: 0,
    primaryUsedPct: usedPct,
    primaryResetsAt: Date.parse('2026-11-01T05:00:00Z'),
    primaryWindowMinutes: 300,
    planType: 'plus',
  }
}

describe('solo increments', () => {
  it('pairs consecutive readings of one session into credit-priced increments', () => {
    const incs = soloIncrements([event(0, 0, 1, 0), event(0, 5, 3, 1000)], { 'gpt-6.1-sol': SOL })
    expect(incs).toEqual([{ at: Date.parse('2026-11-01T00:00:00Z'), day: '2026-11-01', model: 'gpt-6.1-sol', primaryPct: 2, inputMillions: 1, credits: 50 }])
  })

  it('drops overlapping sessions, model switches, long gaps, counter resets and other plans', () => {
    const prices = { 'gpt-6.1-sol': SOL, 'gpt-6.1-terra': TERRA }
    expect(soloIncrements([event(0, 0, 1, 0), event(1, 3, 1, 0), event(0, 5, 3, 1000)], prices)).toEqual([])
    expect(soloIncrements([event(0, 0, 1, 0), event(0, 5, 3, 1000, 'gpt-6.1-terra')], prices)).toEqual([])
    expect(soloIncrements([event(0, 0, 1, 0), event(0, 45, 3, 1000)], prices)).toEqual([])
    expect(soloIncrements([event(0, 0, 5, 1000), event(0, 5, 1, 2000)], prices)).toEqual([])
    expect(soloIncrements([{ ...event(0, 0, 1, 0), planType: 'pro' }, { ...event(0, 5, 3, 1000), planType: 'pro' }], prices)).toEqual([])
  })

  it('keeps increments on unpriced models with credits = null', () => {
    expect(soloIncrements([event(0, 0, 1, 0, 'new-model'), event(0, 5, 2, 10, 'new-model')], {})[0]?.credits).toBeNull()
  })
})

function inc(day: string, model: string, primaryPct: number, creditAmount: number | null): Increment {
  return { at: Date.parse(day), day, model, primaryPct, inputMillions: 0, credits: creditAmount }
}

describe('scale learner', () => {
  it('computes daily pooled and per-model scales, skipping thin days', () => {
    const scales = dailyScales([inc('2026-11-01', 'a', 10, 40), inc('2026-11-01', 'b', 5, 10), inc('2026-11-02', 'a', 1, 5)])
    expect(scales).toEqual([
      { day: '2026-11-01', model: null, scale: 15 / 50, credits: 50, primaryPct: 15 },
      { day: '2026-11-01', model: 'a', scale: 10 / 40, credits: 40, primaryPct: 10 },
    ])
  })

  it('pooled is the ratio of sums; conservative is the max daily scale', () => {
    const incs = [inc('2026-11-01', 'a', 30, 100), inc('2026-11-02', 'a', 60, 100)]
    expect(pooledScale(incs)).toBeCloseTo(0.45)
    expect(conservativeScale(incs)).toBeCloseTo(0.6)
  })

  it('gives a model its own scale only after enough days of drift', () => {
    const days = Array.from({ length: 8 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    const incs = days.flatMap(d => [inc(d, 'steady', 50, 100), inc(d, 'drifty', 100, 100)])
    expect(ownModelScales(incs, 30, 8).get('drifty')).toBeCloseTo(1)
    expect(ownModelScales(incs, 30, 9).size).toBe(0)
  })
})

describe('prequential health', () => {
  const days = Array.from({ length: 10 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)

  it('a stable meter scores zero error and is healthy', () => {
    const incs = days.map(d => inc(d, 'a', 50, 100))
    const r = prequential(incs, estimators.conservative, 14)
    expect(r).toMatchObject({ days: 9, wapePct: 0, signedErrorPct: 0, underPredictedDays: 0 })
    expect(assessHealth(r, HEALTH)).toEqual({ healthy: true, reasons: [] })
  })

  it('a meter that keeps getting more expensive is under-predicted and fails closed', () => {
    const incs = days.map((d, i) => inc(d, 'a', 30 + 10 * i, 100))
    const r = prequential(incs, estimators.pooled, 14)
    expect(r.underPredictedShare).toBe(1)
    expect(r.worstRunningPts).toBeLessThan(0)
    const health = assessHealth(r, HEALTH)
    expect(health.healthy).toBe(false)
    expect(health.reasons.join(' ')).toMatch(/under-predicted/)
  })

  it('with no history it is unscored, which also fails closed', () => {
    expect(assessHealth(prequential([], estimators.conservative, 14), HEALTH).healthy).toBe(false)
  })
})

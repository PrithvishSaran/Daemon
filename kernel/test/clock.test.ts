import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Clock } from '../src/clock.ts'

describe('clock', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-11-07T00:00:00Z') }))
  afterEach(() => vi.useRealTimers())

  it('ticks on start and every interval, and reports liveness', () => {
    const clock = new Clock(1000)
    const ticks: string[] = []
    clock.onTick(at => ticks.push(at.toISOString()))
    expect(clock.isLive()).toBe(false)
    clock.start()
    vi.advanceTimersByTime(2500)
    expect(ticks).toEqual(['2026-11-07T00:00:00.000Z', '2026-11-07T00:00:01.000Z', '2026-11-07T00:00:02.000Z'])
    expect(clock.isLive()).toBe(true)
    clock.stop()
    vi.advanceTimersByTime(5000)
    expect(ticks).toHaveLength(3)
    expect(clock.isLive()).toBe(false)
  })

  it('a listener that throws is reported and skipped: the others still run and the clock keeps ticking', () => {
    const errors: string[] = []
    const clock = new Clock(1000, () => new Date(), error => errors.push(String(error)))
    const ticks: number[] = []
    clock.onTick(() => { throw new Error('alert has 74 words; the cap is 60') })
    clock.onTick(() => ticks.push(1))
    clock.start()
    vi.advanceTimersByTime(2000)
    expect(ticks).toHaveLength(3)
    expect(errors).toEqual(Array(3).fill('Error: alert has 74 words; the cap is 60'))
    expect(clock.isLive()).toBe(true)
    clock.stop()
  })
})

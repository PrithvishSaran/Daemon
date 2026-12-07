import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RestartPolicy } from '../src/restart-policy.ts'
import { RotatingLog } from '../src/rotating-log.ts'

describe('restart policy', () => {
  it('backs off exponentially up to the cap, then gives up after N restarts in the window', () => {
    const policy = new RestartPolicy({ initialMs: 5_000, maxMs: 300_000, maxRestarts: 5, windowMs: 1_800_000 })
    expect([0, 1, 2, 3, 4].map(i => policy.next(i))).toEqual([5_000, 10_000, 20_000, 40_000, 80_000])
    expect(policy.next(5)).toBeNull()
    expect(policy.next(1_800_010)).toBe(5_000)
  })

  it('never waits longer than the cap', () => {
    const policy = new RestartPolicy({ initialMs: 5_000, maxMs: 300_000, maxRestarts: 100, windowMs: 1e12 })
    const delays = Array.from({ length: 10 }, (_, i) => policy.next(i))
    expect(Math.max(...delays.map(Number))).toBe(300_000)
  })

  it('keeps every restart of the last day for the host self-watch of the kernel', () => {
    const policy = new RestartPolicy({ initialMs: 5, maxMs: 10, maxRestarts: 2, windowMs: 1000 })
    const t0 = Date.parse('2026-11-10T12:00:00Z')
    policy.next(t0 - 90_000_000)
    policy.next(t0 - 3_600_000)
    policy.next(t0)
    expect(policy.restartsSince(t0)).toEqual([new Date(t0 - 3_600_000).toISOString(), new Date(t0).toISOString()])
  })
})

describe('rotating log', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

  it('rotates past maxBytes and keeps at most `files` files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-log-'))
    dirs.push(dir)
    const file = join(dir, 'x.log')
    const log = new RotatingLog(file, { maxBytes: 10, files: 3 })
    for (const line of ['aaaaaaaa\n', 'bbbbbbbb\n', 'cccccccc\n', 'dddddddd\n']) log.write(line)
    expect(readFileSync(file, 'utf8')).toBe('dddddddd\n')
    expect(readFileSync(`${file}.1`, 'utf8')).toBe('cccccccc\n')
    expect(readFileSync(`${file}.2`, 'utf8')).toBe('bbbbbbbb\n')
    expect(existsSync(`${file}.3`)).toBe(false)
  })
})

import { existsSync, readdirSync, statSync, statfsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The `disk` and `file-age` watch probes, measured on the machine that has the path
 *. A site reports ages and sizes, never its own wall time, so every durable time stays
 * on the brain's clock.
 */

export function diskFreeGb(path: string): { freeGb: number } {
  const fs = statfsSync(path)
  return { freeGb: Math.round((fs.bavail * fs.bsize) / 1e8) / 10 }
}

/** Hours since the newest change of a file, or of a folder and its direct entries; null when the path is missing. */
export function newestAgeHours(path: string, now: number = Date.now()): { hours: number } | null {
  if (!existsSync(path)) return null
  const stat = statSync(path)
  const newest = stat.isDirectory()
    ? Math.max(stat.mtimeMs, ...readdirSync(path).map(f => statSync(join(path, f)).mtimeMs))
    : stat.mtimeMs
  return { hours: Math.round((now - newest) / 360_000) / 10 }
}

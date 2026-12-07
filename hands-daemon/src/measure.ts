import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { MeasureKind } from '@daemon/contract'
import { diskFreeGb, measureEndpoints, measureLayout, newestAgeHours } from '@daemon/site-probes'

/**
 * The path probes: fixed templates over a path on this machine, as this world's
 * principal. Null when the path is not there; the caller reads that as "could not measure".
 */
export function measurePath(kind: MeasureKind, path: string): Record<string, unknown> | null {
  if (!isAbsolute(path) || !existsSync(path)) return null
  switch (kind) {
    case 'layout': return statSync(path).isDirectory() ? { ...measureLayout(path) } : null
    case 'endpoints': return statSync(path).isDirectory() ? { ...measureEndpoints(path) } : null
    case 'disk': return diskFreeGb(path)
    case 'file-age': return newestAgeHours(path)
  }
}

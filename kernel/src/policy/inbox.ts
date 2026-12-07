import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Policy } from '@daemon/contract'
import { parse } from 'yaml'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from './store.ts'

/**
 * The Policy inbox: a file the owner (or `daemon setup`) writes to change Policy without kernel
 * RPC, which tools in the owner's session cannot reach.
 * `<OS_HOME>/policy/pending.yaml` holds a partial Policy; it is merged onto the current revision,
 * validated, and stored as a new revision. The file is then renamed `applied-<rev>.yaml`, or
 * `rejected-<time>.yaml` with the reason in the ledger.
 */
export function applyPolicyInbox(osHome: string, store: PolicyStore, ledger: Ledger, now: Date): number | null {
  const dir = join(osHome, 'policy')
  const pending = join(dir, 'pending.yaml')
  if (!existsSync(pending)) return null
  try {
    const patch = parse(readFileSync(pending, 'utf8')) as unknown
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('pending.yaml must be a mapping')
    const merged = deepMerge(store.current().policy, patch as Record<string, unknown>) as Policy
    const revision = store.propose(merged, 'owner-file', 'policy/pending.yaml')
    renameSync(pending, join(dir, `applied-${revision}.yaml`))
    return revision
  } catch (error) {
    mkdirSync(dir, { recursive: true })
    renameSync(pending, join(dir, `rejected-${now.toISOString().replaceAll(':', '-')}.yaml`))
    ledger.append({ kind: 'policy.rejected', actor: 'owner-file', data: { error: String(error).slice(0, 1000) } })
    return null
  }
}

/** Plain objects merge key by key; anything else (arrays, values, null) replaces. */
export function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) out[key] = key in base ? deepMerge(base[key], value) : value
  return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

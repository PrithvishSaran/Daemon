import type { DatabaseSync } from 'node:sqlite'
import { type Policy, PolicySchema } from '@daemon/contract'

/** Reads the newest Policy revision through the host's read-only handle. */
export function readCurrentPolicy(db: DatabaseSync): { revision: number, policy: Policy } {
  const row = db.prepare('SELECT revision, document FROM policy_revisions ORDER BY revision DESC LIMIT 1').get()
  if (!row) throw new Error('os.db has no Policy revision yet; the kernel seeds one on first boot')
  return { revision: Number(row.revision), policy: PolicySchema.parse(JSON.parse(String(row.document))) }
}

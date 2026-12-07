import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { DaemonPaths } from '@daemon/contract'
import type { Gateway } from '../gateway/gateway.ts'
import type { Ledger } from '../ledger.ts'
import { writeBundle } from './bundle.ts'
import { deployment, seal } from './deployment.ts'

/**
 * `/brain handover`: this install stops being the brain. The order of the steps is the
 * cut-over: the last message goes out, the kill switch goes on, every adapter stops, the seal is
 * written, and only then the bundle exists. So the old brain and the new one can never both answer.
 */
export async function handover(deps: {
  readonly db: DatabaseSync
  readonly ledger: Ledger
  readonly gateway: Gateway
  readonly paths: DaemonPaths
  readonly now: () => Date
  readonly schema: number
  readonly threadId: string
  readonly done: () => void
}): Promise<string> {
  const { db, ledger, gateway, now } = deps
  const current = deployment(db)
  const { itemId } = gateway.enqueueFromHost({
    threadId: deps.threadId, purpose: 'result', text: 'Handing over. This install stops answering now.', idempotencyKey: `handover:${current.epoch}`,
  })
  // Wait for the last message to leave (a minute at most: a dead platform must not block the move).
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && db.prepare("SELECT 1 FROM outbox_items WHERE item_id = ? AND state = 'sent'").get(itemId) === undefined) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  gateway.pause('owner:handover')
  gateway.stop()
  ledger.append({ kind: 'brain.adapters-stopped', actor: 'kernel', data: { epoch: current.epoch } })
  seal(db, ledger, now(), current.epoch + 1, 'planned handover')
  const dir = join(deps.paths.osHome, 'backups', `handover-${current.epoch}`)
  writeBundle(db, deps.paths, dir, {
    at: now().toISOString(), deployment: current.deploymentId, epoch: current.epoch, schema: deps.schema, timeZone: current.timeZone, sealed: true,
  })
  ledger.append({ kind: 'brain.bundle', actor: 'kernel', data: { dir, epoch: current.epoch } })
  deps.done()
  return dir
}

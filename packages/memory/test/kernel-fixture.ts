import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, withReadOnly } from '@daemon/core'
import { startKernel } from '@daemon/kernel'
import { afterEach } from 'vitest'

/** Shared by the Level 1 tests: a real kernel with the owner's conversation already captured. */

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

export async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A real kernel with owner `eli`, two of eli's messages and one delivered reply captured. */
export async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'daemon-l1-'))
  const paths = resolvePaths({ DAEMON_HOME: home })
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  let kernel = await startKernel({ paths, adapters: [adapter], tickMs: 30 })
  cleanups.push(async () => {
    await kernel.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const client = await KernelClient.connectTo(paths)
  cleanups.unshift(() => client.close())
  const q = <T>(sql: string, ...params: string[]) => withReadOnly(paths.dbPath, db => db.prepare(sql).all(...params) as T[])

  adapter.receive({ from: 'eli', text: 'I moved from bash to PowerShell last year and I write all my scripts in it now.' })
  adapter.receive({ from: 'eli', text: 'My team ships the billing service on Fridays.' })
  await eventually(() => q('SELECT 1 FROM mem_messages').length === 2)
  const owner = q<{ person_id: string }>("SELECT person_id FROM persons WHERE class = 'owner'")[0]!.person_id
  const [envelope] = q<{ envelope_id: string, thread_id: string }>('SELECT envelope_id, thread_id FROM envelopes ORDER BY received_at DESC LIMIT 1')
  await client.call('gateway.enqueue', { threadId: envelope!.thread_id, purpose: 'answer', text: 'Noted: you deploy billing on Fridays and use PowerShell.', replyToEnvelopeId: envelope!.envelope_id, idempotencyKey: 'reply-1' })
  await eventually(() => q("SELECT 1 FROM mem_messages WHERE role = 'agent'").length === 1)
  /** Stops the kernel until `up`; the client has seen it go when this returns, as after a real crash. */
  const down = async () => {
    await kernel.stop()
    await client.call('health', {}).catch(() => {})
  }
  const up = async () => {
    kernel = await startKernel({ paths, adapters: [new FakeAdapter()], tickMs: 30 })
  }
  return { adapter, client, q, owner, paths, down, up }
}


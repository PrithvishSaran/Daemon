import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DaemonPaths, resolvePaths } from '@daemon/contract'
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import type { MessageSourceMap } from '@deepseek-ai/dsh-llm'
import { KernelClient, openReadOnly } from '../src/index.ts'

const KERNEL_MAIN = join(import.meta.dirname, '..', '..', '..', 'kernel', 'src', 'main.ts')
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/** Starts the kernel as its own process (as the supervisor does) and waits for `kernel ready`. */
async function spawnKernel(): Promise<{ paths: DaemonPaths, child: ChildProcess }> {
  const home = mkdtempSync(join(tmpdir(), 'daemon-test-'))
  const paths = resolvePaths({ DAEMON_HOME: home })
  const child = spawn(process.execPath, [KERNEL_MAIN], { env: { ...process.env, DAEMON_HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] })
  cleanups.push(() => {
    child.kill('SIGKILL')
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await new Promise<void>((resolve, reject) => {
    child.stdout!.setEncoding('utf8').on('data', (line: string) => line.includes('kernel ready') && resolve())
    child.once('exit', code => reject(new Error(`kernel exited early with ${code}`)))
  })
  return { paths, child }
}

describe('host read-only view of os.db', () => {
  it('sees a commit made by the kernel process, and cannot write', async () => {
    const { paths } = await spawnKernel()
    const db = openReadOnly(paths.dbPath)
    cleanups.unshift(() => db.close())
    const client = await KernelClient.connectTo(paths)
    const { id } = await client.call('ledger.append', { kind: 'test.commit', actor: 'host' })
    client.close()
    expect(db.prepare('SELECT kind FROM ledger WHERE id = ?').get(id)).toEqual({ kind: 'test.commit' })
    expect(() => db.exec("INSERT INTO ledger (id, at, kind, actor) VALUES ('x', 'x', 'x', 'x')")).toThrow(/readonly/)
  })

  it('still reads after the kernel is killed', async () => {
    const { paths, child } = await spawnKernel()
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGKILL')
    await exited
    const db = openReadOnly(paths.dbPath)
    cleanups.unshift(() => db.close())
    expect(db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'kernel.boot'").get()).toEqual({ n: 1 })
  })

  it('refuses to create os.db', () => {
    expect(() => openReadOnly(join(tmpdir(), 'daemon-missing', 'os.db'))).toThrow(/kernel creates it/)
  })
})

describe('message sources', () => {
  it('extends dsh MessageSourceMap with the four daemon kinds', () => {
    expectTypeOf<MessageSourceMap['gateway']['kind']>().toEqualTypeOf<'gateway'>()
    expectTypeOf<MessageSourceMap['relay']['kind']>().toEqualTypeOf<'relay'>()
    expectTypeOf<MessageSourceMap['memory']['kind']>().toEqualTypeOf<'memory'>()
    expectTypeOf<MessageSourceMap['learner']['kind']>().toEqualTypeOf<'learner'>()
    expectTypeOf<MessageSourceMap['user']>().toEqualTypeOf<{ kind: 'user' }>()
  })
})

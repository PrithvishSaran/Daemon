import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DaemonPaths, resolvePaths } from '@daemon/contract'
import { openReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import { type SupervisorConfig, SupervisorConfigSchema, configPath } from '../src/config.ts'
import { Supervisor } from '../src/supervisor.ts'

const REPO = join(import.meta.dirname, '..', '..')
const node = process.execPath

function testConfig(): SupervisorConfig {
  return SupervisorConfigSchema.parse({
    kernel: { command: node, args: [join(REPO, 'kernel', 'src', 'main.ts'), '--supervised'] },
    host: { command: node, args: [join(import.meta.dirname, 'fixtures', 'fake-host.ts')] },
    healthIntervalMs: 200,
    backoff: { initialMs: 100, maxMs: 1000, maxRestarts: 5, windowMs: 60_000 },
  })
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function tempPaths(): DaemonPaths {
  const home = mkdtempSync(join(tmpdir(), 'daemon-sup-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  return resolvePaths({ DAEMON_HOME: home })
}

async function startSupervisor(): Promise<{ sup: Supervisor, paths: DaemonPaths }> {
  const paths = tempPaths()
  const sup = new Supervisor(paths, testConfig())
  cleanups.unshift(() => sup.stop())
  await sup.start()
  return { sup, paths }
}

function alive(pid: number | null | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function hardKill(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  else process.kill(pid, 'SIGKILL')
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

describe('supervisor', () => {
  it('starts the kernel, then the host', async () => {
    const { sup } = await startSupervisor()
    const status = sup.status()
    expect(status.kernel).toMatchObject({ state: 'running' })
    expect(status.host).toMatchObject({ state: 'running' })
    expect(alive(status.kernel!.pid) && alive(status.host!.pid)).toBe(true)
  })

  it('a hard-killed host restarts while the kernel keeps running', async () => {
    const { sup } = await startSupervisor()
    const kernelPid = sup.status().kernel!.pid
    const hostPid = sup.status().host!.pid!
    hardKill(hostPid)
    await waitFor(() => sup.status().host!.state === 'running' && sup.status().host!.pid !== hostPid)
    expect(sup.status().kernel).toMatchObject({ state: 'running', pid: kernelPid })
    expect(alive(sup.status().host!.pid)).toBe(true)
  })

  it('a hard-killed kernel restarts', async () => {
    const { sup } = await startSupervisor()
    const kernelPid = sup.status().kernel!.pid!
    hardKill(kernelPid)
    await waitFor(() => sup.status().kernel!.state === 'running' && sup.status().kernel!.pid !== kernelPid)
    expect(alive(sup.status().kernel!.pid)).toBe(true)
  })

  it('the STOP file keeps the host down until it is removed; the kernel stays up', async () => {
    const { sup, paths } = await startSupervisor()
    const kernelPid = sup.status().kernel!.pid
    const hostPid = sup.status().host!.pid!
    mkdirSync(paths.supervisorDir, { recursive: true })
    writeFileSync(paths.stopFile, '')
    await waitFor(() => sup.status().host!.state === 'held' && !alive(hostPid))
    await new Promise(resolve => setTimeout(resolve, 600))
    expect(sup.status().host).toMatchObject({ state: 'held', pid: null })
    expect(sup.status().kernel).toMatchObject({ state: 'running', pid: kernelPid })
    unlinkSync(paths.stopFile)
    await waitFor(() => sup.status().host!.state === 'running' && alive(sup.status().host!.pid))
  })

  it('a clean stop closes the kernel gracefully and leaves no process behind', async () => {
    const paths = tempPaths()
    const sup = new Supervisor(paths, testConfig())
    await sup.start()
    const { kernel, host } = sup.status()
    await sup.stop()
    await waitFor(() => !alive(kernel!.pid) && !alive(host!.pid))
    const db = openReadOnly(paths.dbPath)
    expect(db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'kernel.stop'").get()).toEqual({ n: 1 })
    db.close()
  })

  // Job-object semantics; on Linux the service manager (systemd cgroup) kills what is left.
  it.skipIf(process.platform !== 'win32')('if the supervisor itself is killed, Windows kills the kernel and host with it', async () => {
    const paths = tempPaths()
    mkdirSync(paths.supervisorDir, { recursive: true })
    writeFileSync(configPath(paths), stringify(testConfig()))
    const child: ChildProcess = spawn(node, [join(REPO, 'supervisor', 'src', 'main.ts')], {
      env: { ...process.env, DAEMON_HOME: paths.dshHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    cleanups.unshift(() => { if (child.pid) hardKill(child.pid) })
    const stateFile = join(paths.supervisorDir, 'state.json')
    let state: { kernel: { pid: number }, host: { pid: number } } | undefined
    await waitFor(() => {
      try {
        state = JSON.parse(readFileSync(stateFile, 'utf8'))
        return alive(state!.kernel.pid) && alive(state!.host.pid)
      } catch {
        return false
      }
    }, 20_000)
    spawnSync('taskkill', ['/PID', String(child.pid), '/F'], { windowsHide: true })
    await waitFor(() => !alive(state!.kernel.pid) && !alive(state!.host.pid))
  })

  it('refuses to run two supervisors for one home', async () => {
    const { paths } = await startSupervisor()
    await expect(new Supervisor(paths, testConfig()).start()).rejects.toThrow(/another supervisor/)
  })

  it('role site: no kernel, host or panel; the hands daemon and the site link run, and an old os.db is sealed first', async () => {
    const paths = tempPaths()
    // A brain's state left from before the join.
    const { startKernel } = await import('../../kernel/src/kernel.ts')
    await (await startKernel({ paths })).stop()
    writeFileSync(paths.installYaml, 'role: site\nsite:\n  name: laptop\n  brain: https://link.example.test\n  deployment: d-1\n  epochSeen: 1\n')
    const fake = { command: node, args: [join(import.meta.dirname, 'fixtures', 'fake-host.ts')] }
    const sup = new Supervisor(paths, SupervisorConfigSchema.parse({ ...testConfig(), hands: fake, panel: fake, siteLink: fake }))
    cleanups.unshift(() => sup.stop())
    await sup.start()
    const status = sup.status()
    expect(status.role).toBe('site')
    expect(status.kernel).toMatchObject({ state: 'held', pid: null })
    expect(status.host).toMatchObject({ state: 'stopped', pid: null })
    expect(status.panel).toMatchObject({ state: 'stopped', pid: null })
    expect(alive(status.hands!.pid) && alive(status.siteLink!.pid)).toBe(true)
    const db = openReadOnly(paths.dbPath)
    expect(db.prepare('SELECT sealed_for_epoch FROM deployment').get()).toMatchObject({ sealed_for_epoch: 2 })
    db.close()
  })

  it('a kernel that refuses to run is held down, not restarted', async () => {
    const paths = tempPaths()
    const { startKernel, sealForJoin } = await import('../../kernel/src/kernel.ts')
    await (await startKernel({ paths })).stop()
    sealForJoin(paths, 'test')
    const sup = new Supervisor(paths, testConfig())
    cleanups.unshift(() => sup.stop())
    await sup.start()
    await new Promise(resolve => setTimeout(resolve, 600))
    const status = sup.status()
    expect(status.kernel).toMatchObject({ state: 'held', recentRestarts: 0 })
    expect(status.heldReason).toMatch(/not the brain/)
    expect(status.host).toMatchObject({ state: 'stopped' })
  })
})

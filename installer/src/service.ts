import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { type DaemonPaths, resolvePaths } from '../../packages/contract/src/paths.ts'
import type { Layout } from './layout.ts'
import { UserError, say } from './run.ts'

/** Running the supervisor in the background, stopping it, and finding the app's sign-in link. */

/**
 * The supervisor binds this pipe as its single-instance lock, so a connection means it is up. A
 * refused one (EPERM) means it exists but belongs to another logon session, such as the boot task.
 */
export function supervisorRunning(paths: DaemonPaths = resolvePaths()): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect(`${paths.pipeName}-supervisor`)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EPERM' || error.code === 'EACCES'))
  })
}

const hostLog = (paths: DaemonPaths) => join(paths.logDir, 'host.log')

/** The last `dsh web: <url>` line the host printed: its address with this start's sign-in token. */
export function appUrl(paths: DaemonPaths = resolvePaths(), from = 0): string | null {
  const file = hostLog(paths)
  if (!existsSync(file)) return null
  const text = readFileSync(file, 'utf8').slice(from)
  const urls = [...text.matchAll(/dsh web: (http\S+)/g)].map(m => m[1]!)
  return urls.at(-1) ?? null
}

export async function start(l: Layout, { wait = true } = {}): Promise<void> {
  const paths = resolvePaths()
  if (!existsSync(join(paths.supervisorDir, 'supervisor.yaml'))) throw new UserError('daemon is not installed yet: run `daemon install` first.')
  if (await supervisorRunning(paths)) {
    say('daemon is already running.')
    return printUrl(paths)
  }
  if (existsSync(paths.stopFile)) say(`Note: ${paths.stopFile} exists, so the app stays held down until you delete it.`)
  const logFrom = existsSync(hostLog(paths)) ? statSync(hostLog(paths)).size : 0
  // The supervisor logs to logs/supervisor.log itself; only a crash before that log opens lands here.
  mkdirSync(paths.logDir, { recursive: true })
  const crash = openSync(join(paths.logDir, 'supervisor.err'), 'a')
  const child = spawn(process.execPath, [join(l.repo, 'supervisor', 'src', 'main.ts')], {
    cwd: l.repo,
    detached: true,
    stdio: ['ignore', 'ignore', crash],
    windowsHide: true,
  })
  child.unref()
  say(`daemon is starting (supervisor pid ${child.pid}).`)
  if (!wait) return
  say('Waiting for the app (up to two minutes on a first start)...')
  for (let i = 0; i < 120; i++) {
    await sleep(1000)
    const url = appUrl(paths, logFrom)
    if (url) return say(`\nOpen daemon: ${url}`)
    if (i > 5 && !(await supervisorRunning(paths))) throw new UserError(`The supervisor stopped. See ${join(paths.logDir, 'supervisor.log')} and supervisor.err there.`)
  }
  say(`The app has not reported its address yet; \`daemon status\` and ${paths.logDir} show what it is doing.`)
}

export async function stop(): Promise<boolean> {
  const paths = resolvePaths()
  if (!(await supervisorRunning(paths))) {
    say('daemon is not running.')
    return false
  }
  writeFileSync(join(paths.supervisorDir, 'SHUTDOWN'), new Date().toISOString())
  say('Stopping daemon...')
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    if (!(await supervisorRunning(paths))) {
      say('daemon stopped.')
      return true
    }
  }
  throw new UserError('daemon did not stop within a minute. If it runs as a boot task or service, stop it there.')
}

export async function status(): Promise<void> {
  const paths = resolvePaths()
  const running = await supervisorRunning(paths)
  say(`daemon: ${running ? 'running' : 'stopped'}   home: ${paths.dshHome}`)
  const state = running ? supervisorState(paths) : null
  if (state) {
    for (const name of ['kernel', 'host', 'hands', 'panel', 'siteLink']) {
      const slot = state[name] as { state: string, pid: number | null } | null | undefined
      if (slot) say(`  ${name.padEnd(9)} ${slot.state}${slot.pid ? ` (pid ${slot.pid})` : ''}`)
    }
    if (state.heldReason) say(`  held: ${String(state.heldReason)}`)
    printUrl(paths)
  }
}

/** The supervisor's last written view of its children. */
function supervisorState(paths: DaemonPaths): Record<string, unknown> | null {
  const file = join(paths.supervisorDir, 'state.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : null
}

/** The app's link, only while the host runs (a held or stopped host leaves an old link in its log). */
function liveUrl(paths: DaemonPaths): string | null {
  return (supervisorState(paths)?.host as { state?: string } | null | undefined)?.state === 'running' ? appUrl(paths) : null
}

function printUrl(paths: DaemonPaths): void {
  const url = liveUrl(paths)
  if (url) say(`Open daemon: ${url}`)
}

/** Opens the app in the default browser. */
export async function open(): Promise<void> {
  const paths = resolvePaths()
  const url = (await supervisorRunning(paths)) ? liveUrl(paths) : null
  if (!url) throw new UserError('daemon is not running (or the app is still starting): run `daemon start`.')
  const [command, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] as const
    : process.platform === 'darwin' ? ['open', [url]] as const : ['xdg-open', [url]] as const
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  say(url)
}

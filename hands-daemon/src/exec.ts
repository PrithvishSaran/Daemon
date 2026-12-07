import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { HandsPaths, HandsRequest } from '@daemon/contract'
import { INHERITED_ENV, corepackEnv, ticketCwd } from './children.ts'

/**
 * Check commands in the hands world: the checker's code
 * runs a contract criterion's command, or a reproduction, as the hands principal in the Ticket's
 * worktree, never in the host. `HANDS_SHELL` (Windows PowerShell with no profile, or `/bin/sh`), the
 * daemon's scrubbed environment, a time limit that kills the whole process tree, and the last 16 KB
 * of output.
 */

export interface ExecResult {
  readonly exitCode: number | null
  readonly output: string
  readonly timedOut: boolean
  readonly ms: number
}

const OUTPUT_TAIL = 16 * 1024

export function powershellPath(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** `signal` aborts when the connection that asked closes: the command dies with it. */
export function execCommand(paths: HandsPaths, request: Extract<HandsRequest, { op: 'exec' }>, signal?: AbortSignal): Promise<ExecResult> {
  const cwd = ticketCwd(paths, request.ticketId, request.cwd)
  return runShell(cwd, join(paths.homesDir, request.ticketId, 'tmp'), { ...corepackEnv(paths), DAEMON_TICKET_ID: request.ticketId }, request.command, request.timeoutSeconds, signal)
}

/**
 * A watch's probe: the owner's command, or a fixed git or audit line, in a site's
 * folder, with the same scrubbed environment and limits as a contract check.
 */
export function watchCommand(paths: HandsPaths, request: Extract<HandsRequest, { op: 'watch' }>, signal?: AbortSignal): Promise<ExecResult> {
  if (!isAbsolute(request.cwd) || !existsSync(request.cwd) || !statSync(request.cwd).isDirectory()) {
    return Promise.resolve({ exitCode: null, output: `the site folder ${request.cwd} is missing`, timedOut: false, ms: 0 })
  }
  const proxy: Record<string, string> = request.proxy === undefined ? {} : { HTTPS_PROXY: request.proxy, HTTP_PROXY: request.proxy, NO_PROXY: '127.0.0.1,localhost,::1' }
  return runShell(request.cwd, join(paths.homesDir, 'watches', 'tmp'), { ...corepackEnv(paths), DAEMON_WATCH_ID: request.watchId, ...proxy }, request.command, request.timeoutSeconds, signal)
}

/** The shell argv for a command line on a platform (see `HANDS_SHELL`). */
export function shellArgv(command: string, platform: NodeJS.Platform = process.platform): readonly [string, string[]] {
  return platform === 'win32'
    ? [powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]]
    : ['/bin/sh', ['-c', command]]
}

function runShell(cwd: string, tmp: string, extra: Record<string, string>, command: string, timeoutSeconds: number, signal?: AbortSignal): Promise<ExecResult> {
  mkdirSync(tmp, { recursive: true })
  const env: Record<string, string> = {}
  for (const name of INHERITED_ENV) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  Object.assign(env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...extra })

  const started = Date.now()
  return new Promise((resolve) => {
    const [file, args] = shellArgv(command)
    // Off Windows the shell leads its own process group, so the time limit can kill everything it started.
    const child = spawn(file, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const take = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL)
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    let timedOut = false
    const killTree = () => {
      if (child.pid === undefined) return
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutSeconds * 1000)
    signal?.addEventListener('abort', killTree, { once: true })
    const done = (exitCode: number | null) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', killTree)
      resolve({ exitCode: timedOut ? null : exitCode, output, timedOut, ms: Date.now() - started })
    }
    child.once('error', (error) => {
      output += String(error)
      done(null)
    })
    child.once('close', done)
  })
}

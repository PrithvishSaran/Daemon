import { spawnSync } from 'node:child_process'
import { delimiter, dirname, join } from 'node:path'

export function say(text: string): void {
  console.log(text)
}

export function step(text: string): void {
  console.log(`\n==> ${text}`)
}

/** Thrown for a problem the person can fix; `main` prints the message alone, without a stack. */
export class UserError extends Error {}

/**
 * The environment every child runs with: this Node first on PATH (harness scripts start plain `node`),
 * then the installer's own pnpm.
 */
export function childEnv(toolsDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
  const path = [dirname(process.execPath), join(toolsDir, 'pnpm', 'node_modules', '.bin'), process.env[key] ?? ''].join(delimiter)
  return { ...process.env, [key]: path, ...extra }
}

export interface RunOptions {
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  /** Capture stdout and return it instead of showing it. */
  readonly capture?: boolean
}

/** Runs a program to completion; a non-zero exit throws with the command line. */
export function run(command: string, args: readonly string[], options: RunOptions): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8',
    // The harness's file list alone is several MB; the 1 MB default fails with ENOBUFS.
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.error) throw new UserError(`${command} could not start: ${result.error.message}`)
  if (result.status !== 0) throw new UserError(`${command} ${args.join(' ')} failed (exit ${result.status ?? result.signal})`)
  return options.capture ? result.stdout.trim() : ''
}

/** Like `run`, but a failure is a value: for probes such as `git status`. */
export function probe(command: string, args: readonly string[], cwd: string): { ok: boolean, out: string } {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  return { ok: !result.error && result.status === 0, out: (result.stdout ?? '').trim() }
}

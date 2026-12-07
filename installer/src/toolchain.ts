import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Layout } from './layout.ts'
import { UserError, childEnv, probe, run, step } from './run.ts'

/** daemon and the harness both need `node:sqlite` and type stripping as shipped in 24.9. */
export const MIN_NODE: readonly [number, number] = [24, 9]

export function nodeOk(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

export function requireNode(): void {
  if (!nodeOk()) throw new UserError(`daemon needs Node ${MIN_NODE.join('.')} or newer; this is ${process.version}. Run install.ps1 / install.sh, which fetches one.`)
}

export function requireGit(cwd: string): void {
  if (!probe('git', ['--version'], cwd).ok) throw new UserError('git is not on PATH. Install it (https://git-scm.com) and run this again.')
}

export function pnpmEntry(tools: string): string {
  return join(tools, 'pnpm', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
}

/** The pinned pnpm, installed into `<prefix>/.tools/pnpm` so nothing global is touched. */
export function ensurePnpm(l: Layout): void {
  if (existsSync(pnpmEntry(l.tools)) && pnpm(l, ['--version'], l.repo, true) === l.pin.pnpm) return
  step(`Fetching pnpm ${l.pin.pnpm}`)
  const npm = join(process.execPath, '..', process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js')
  if (!existsSync(npm)) throw new UserError(`npm was not found beside ${process.execPath}; install a full Node ${MIN_NODE.join('.')}+ distribution.`)
  run(process.execPath, [npm, 'install', '--no-save', '--no-package-lock', '--prefix', join(l.tools, 'pnpm'), `pnpm@${l.pin.pnpm}`], { cwd: l.prefix })
}

/** Runs the installer's pnpm with this Node; `capture` returns its stdout. */
export function pnpm(l: Layout, args: readonly string[], cwd: string, capture = false, env: NodeJS.ProcessEnv = {}): string {
  return run(process.execPath, [pnpmEntry(l.tools), ...args], { cwd, env: childEnv(l.tools, env), capture })
}

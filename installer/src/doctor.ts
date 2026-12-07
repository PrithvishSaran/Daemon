import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '../../packages/contract/src/paths.ts'
import { harnessBuilt, harnessState, isReleaseHarness } from './harness.ts'
import type { Layout } from './layout.ts'
import { probe, say } from './run.ts'
import { supervisorRunning } from './service.ts'
import { MIN_NODE, nodeOk, pnpmEntry } from './toolchain.ts'

/** `daemon doctor`: what is in place and what is not, with the command that fixes each gap. */
export async function doctor(l: Layout): Promise<boolean> {
  const paths = resolvePaths()
  const state = harnessState(l)
  const credentials = [join(paths.dshHome, '.credentials.yaml'), join(homedir(), '.dsh', '.credentials.yaml')]
  const checks: Array<[ok: boolean, label: string, fix: string]> = [
    [nodeOk(), `Node ${process.versions.node} (needs ${MIN_NODE.join('.')}+)`, 'run install.ps1 / install.sh'],
    // A release install never needs git; a git checkout fetches and updates the harness with it.
    [isReleaseHarness(l.harness) || probe('git', ['--version'], l.repo).ok, isReleaseHarness(l.harness) ? 'git (not needed: installed from a release)' : 'git on PATH', 'install git'],
    [existsSync(pnpmEntry(l.tools)) || state === 'developer', `pnpm ${l.pin.pnpm} in ${l.tools}`, 'daemon install'],
    [state === 'current' || state === 'developer', `harness at ${l.harness} (${state})`, 'daemon install'],
    [state === 'missing' ? false : harnessBuilt(l), 'harness built', 'daemon install --rebuild'],
    [existsSync(join(l.repo, 'node_modules')), 'daemon dependencies', 'daemon install'],
    [existsSync(join(paths.supervisorDir, 'supervisor.yaml')), `home set up at ${paths.dshHome}`, 'daemon install'],
    [credentials.some(existsSync), 'a model sign-in store', 'daemon setup'],
    [await supervisorRunning(paths), 'daemon running', 'daemon start'],
  ]
  for (const [ok, label, fix] of checks) say(`${ok ? ' ok ' : 'MISS'}  ${label}${ok ? '' : `   -> ${fix}`}`)
  return checks.every(([ok]) => ok)
}

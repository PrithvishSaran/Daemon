import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '../../packages/contract/src/paths.ts'
import { buildHarness, harnessState, syncHarness } from './harness.ts'
import type { Layout } from './layout.ts'
import { UserError, childEnv, run, say, step } from './run.ts'
import { ensurePnpm, pnpm, requireGit, requireNode } from './toolchain.ts'

/**
 * `daemon install`: everything a fresh machine needs, and safe to run again at any time. It writes
 * code and build output next to this repo, and in daemon's home only what is still missing: your
 * chats, memory, settings and model sign-ins are never replaced.
 */
export function install(l: Layout, { rebuild = false, port }: { rebuild?: boolean, port?: string } = {}): void {
  requireNode()
  // A release archive brings the harness built; only a harness fetched from git needs git.
  if (harnessState(l) !== 'current') requireGit(l.repo)
  warnLongPath(l)
  ensurePnpm(l)
  const changed = syncHarness(l)
  buildHarness(l, rebuild || changed)
  step('Installing daemon dependencies')
  pnpm(l, ['install', '--frozen-lockfile'], l.repo)
  step('Setting up daemon\'s home')
  run(process.execPath, [join(l.repo, 'packages', 'bundle', 'src', 'install-cli.ts'), '--harness', l.harness, ...(port ? ['--port', port] : [])], { cwd: l.repo, env: childEnv(l.tools) })
}

/** Windows' 260-character path limit breaks deep `node_modules` paths under a long prefix. */
function warnLongPath(l: Layout): void {
  if (process.platform === 'win32' && l.harness.length > 60) {
    say(`Warning: ${l.harness} is a long path; some harness dependencies may hit Windows' path limit. A short folder such as C:\\daemon avoids it.`)
  }
}

/**
 * A copy of `os.db` (and its WAL) before code that may migrate it runs. Taken only while daemon is
 * stopped, so the copy is consistent.
 */
export function backupDatabase(): string | null {
  const paths = resolvePaths()
  if (!existsSync(paths.dbPath)) return null
  const dir = join(paths.dshHome, 'backups', `pre-update-${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}`)
  mkdirSync(dir, { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(paths.dbPath + suffix)) copyFileSync(paths.dbPath + suffix, join(dir, `os.db${suffix}`))
  }
  if (!existsSync(join(dir, 'os.db'))) throw new UserError(`Could not back up ${paths.dbPath}; nothing was changed.`)
  return dir
}

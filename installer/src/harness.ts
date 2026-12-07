import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { type Layout, patchesDir } from './layout.ts'
import { UserError, childEnv, probe, run, say, step } from './run.ts'
import { pnpm } from './toolchain.ts'

/**
 * The harness daemon runs on: upstream at the pinned commit with `harness/patches` applied, built.
 * A checkout the installer did not make (no marker) is a developer's own and is never changed.
 */

/**
 * What the installer last applied: inside `.git` for a checkout it cloned (so it never shows as a
 * change), at the top of the folder for a harness unpacked from a release archive (no `.git`).
 */
export interface Marker { commit: string, patches: string }

export const RELEASE_MARKER = '.daemon-harness.json'

function markerFile(harness: string): string {
  return existsSync(join(harness, '.git')) ? join(harness, '.git', 'daemon-harness.json') : join(harness, RELEASE_MARKER)
}

/** A harness that came built in a release archive: no git, nothing to fetch or build. */
export function isReleaseHarness(harness: string): boolean {
  return !existsSync(join(harness, '.git')) && existsSync(join(harness, RELEASE_MARKER))
}

export function patchFiles(repo: string): string[] {
  const dir = patchesDir(repo)
  return existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.patch')).sort().map(f => join(dir, f)) : []
}

export function wanted(l: Layout): Marker {
  const hash = createHash('sha256')
  for (const file of patchFiles(l.repo)) hash.update(`${basename(file)}\0`).update(readFileSync(file))
  return { commit: l.pin.commit, patches: hash.digest('hex').slice(0, 16) }
}

export type HarnessState = 'missing' | 'developer' | 'current' | 'stale'

export function harnessState(l: Layout): HarnessState {
  if (!existsSync(l.harness)) return 'missing'
  if (!existsSync(markerFile(l.harness))) return 'developer'
  const have = JSON.parse(readFileSync(markerFile(l.harness), 'utf8')) as Marker
  const want = wanted(l)
  return have.commit === want.commit && have.patches === want.patches ? 'current' : 'stale'
}

const git = (l: Layout, args: readonly string[]) => run('git', ['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', ...args], { cwd: l.harness })

/** Brings the harness to the pin; returns true when its sources changed (so it needs a build). */
export function syncHarness(l: Layout): boolean {
  const state = harnessState(l)
  if (state === 'developer') {
    say(`Using your own harness checkout at ${l.harness} (not managed: the installer leaves it as it is).`)
    return false
  }
  if (state === 'current') return false
  if (isReleaseHarness(l.harness)) {
    throw new UserError(`${l.harness} came from a different daemon release than ${l.repo}; run \`daemon update\`, or the install command again.`)
  }
  if (state === 'missing') {
    step(`Fetching DeepSeek Harness ${l.pin.commit.slice(0, 10)}`)
    run('git', ['-c', 'core.longpaths=true', 'clone', '--filter=blob:none', '--no-checkout', l.pin.repository, l.harness], { cwd: l.prefix })
    git(l, ['config', 'core.longpaths', 'true'])
    git(l, ['config', 'core.autocrlf', 'false'])
  } else {
    step(`Moving DeepSeek Harness to ${l.pin.commit.slice(0, 10)}`)
    if (probe('git', ['status', '--porcelain', '--untracked-files=no'], l.harness).out !== '') {
      throw new UserError(`${l.harness} has local changes; commit or discard them, or delete ${markerFile(l.harness)} to manage it yourself.`)
    }
    git(l, ['fetch', '--filter=blob:none', 'origin', l.pin.commit])
  }
  git(l, ['checkout', '-q', '-f', '-B', 'daemon', l.pin.commit])
  const patches = patchFiles(l.repo)
  if (patches.length > 0) {
    step(`Applying ${patches.length} daemon patches to the harness`)
    git(l, ['-c', 'user.name=daemon', '-c', 'user.email=daemon@localhost', 'am', '--keep-cr', '--committer-date-is-author-date', ...patches])
  }
  writeFileSync(markerFile(l.harness), JSON.stringify(wanted(l), null, 2))
  return true
}

/** Dependencies, build outputs and the platform's prebuilt native binaries (not kept in git). */
export function buildHarness(l: Layout, force: boolean): void {
  if (!force && harnessBuilt(l)) return
  step('Installing harness dependencies')
  // `CI` is the harness's own switch to skip installing its git hooks, which an install has no use for.
  pnpm(l, ['install', '--frozen-lockfile'], l.harness, false, { CI: 'true' })
  // A release archive carries the build output (every `lib/` and `apps/web/dist`) already.
  if (!isReleaseHarness(l.harness)) {
    step('Building the harness (several minutes the first time)')
    pnpm(l, ['run', 'build:artifacts'], l.harness)
  }
  fetchNativeBinaries(l)
}

export function harnessBuilt(l: Layout): boolean {
  return existsSync(join(l.harness, 'node_modules')) && existsSync(join(l.harness, 'apps', 'web', 'dist', 'index.html'))
}

/**
 * Linux and macOS need `@deepseek-ai/node-addon-system-<platform>`'s `bin/` (flock, Landlock): a release
 * artifact, so a source checkout lacks it. Windows has no such package.
 */
export function fetchNativeBinaries(l: Layout): void {
  const platformDir = join(l.harness, 'native', 'system', 'packages', `${process.platform}-${process.arch}`)
  if (process.platform === 'win32' || !existsSync(platformDir) || existsSync(join(platformDir, 'bin'))) return
  const manifest = JSON.parse(readFileSync(join(platformDir, 'package.json'), 'utf8')) as { name: string, version: string }
  step(`Fetching ${manifest.name}@${manifest.version} (prebuilt system binaries)`)
  const scratch = mkdtempSync(join(tmpdir(), 'daemon-native-'))
  try {
    const npm = join(process.execPath, '..', '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const tarball = run(process.execPath, [npm, 'pack', `${manifest.name}@${manifest.version}`, '--pack-destination', scratch], { cwd: scratch, env: childEnv(l.tools), capture: true }).split('\n').at(-1)!
    run('tar', ['-xzf', join(scratch, tarball), '-C', scratch], { cwd: scratch })
    cpSync(join(scratch, 'package', 'bin'), join(platformDir, 'bin'), { recursive: true })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

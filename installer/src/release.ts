import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Marker } from './harness.ts'
import type { Layout } from './layout.ts'
import { UserError, run, say, step } from './run.ts'
import { removeTree } from './tree.ts'

/**
 * Installs from a release archive (`daemon dev pack`): one `daemon.tar.gz` with this repo and the
 * harness already patched and built, so a person needs neither git nor a build. Every release
 * carries the same three assets, so `releases/latest/download/<name>` always finds the newest.
 */

export const ARCHIVE = 'daemon.tar.gz'
export const CHECKSUM = `${ARCHIVE}.sha256`
export const RELEASE_FILE = 'release.json'

/** `<repo>/release.json`, written into the archive by the packer; absent in a git checkout. */
export interface ReleaseInfo {
  readonly version: string
  /** `owner/name` on GitHub, where updates come from. */
  readonly repository: string
  readonly harness: Marker
}

export function readRelease(repo: string): ReleaseInfo | null {
  const file = join(repo, RELEASE_FILE)
  if (!existsSync(file) || existsSync(join(repo, '.git'))) return null
  return JSON.parse(readFileSync(file, 'utf8')) as ReleaseInfo
}

/** Where the newest release's assets are: GitHub, or `DAEMON_RELEASE_URL` (a mirror, or a local folder served for a test). */
export function releaseBase(repository: string, env: NodeJS.ProcessEnv = process.env): string {
  return (env.DAEMON_RELEASE_URL ?? `https://github.com/${repository}/releases/latest/download`).replace(/\/+$/, '')
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'daemon-installer' } }).catch((error: Error) => {
    throw new UserError(`Could not reach ${url}: ${error.message}`)
  })
  if (!response.ok || response.body === null) throw new UserError(`${url} answered ${response.status}.`)
  return response
}

/** Downloads the archive to `file` and checks it against the published SHA-256. */
export async function downloadArchive(base: string, file: string): Promise<void> {
  const expected = (await (await get(`${base}/${CHECKSUM}`)).text()).trim().split(/\s+/)[0]?.toLowerCase()
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new UserError(`${base}/${CHECKSUM} holds no SHA-256.`)
  mkdirSync(join(file, '..'), { recursive: true })
  // Read whole (about 100 MB): streaming it through `Readable.fromWeb` tripped an assertion inside
  // Node's fetch when the server closed the connection while the stream was paused.
  const bytes = Buffer.from(await (await get(`${base}/${ARCHIVE}`)).arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) throw new UserError(`The download does not match its checksum (${actual}); nothing was changed.`)
  writeFileSync(file, bytes)
}

/** The system's own tar: on Windows, `System32\tar.exe`, which Git for Windows' tar would shadow on PATH. */
export function tarCommand(env: NodeJS.ProcessEnv = process.env): string {
  return process.platform === 'win32' ? join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
}

export function extract(archive: string, into: string): void {
  mkdirSync(into, { recursive: true })
  run(tarCommand(), ['-xzf', archive, '-C', into], { cwd: into })
}

/** Renames with a few retries: a virus scanner or the search indexer often holds a fresh folder for a moment. */
function move(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 5 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) {
        throw new UserError(`Could not move ${from} (${code}). Close terminals and editors open inside it, then run \`daemon update\` again.`)
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
    }
  }
}

export interface Swap {
  /** Puts the previous release back; used when the new one does not install. */
  readonly undo: () => void
  /** Deletes the previous release once the new one runs. */
  readonly finish: () => void
}

/**
 * Replaces `daemon/` and `deepseek-harness/` under the prefix with the ones in `staging`, keeping the
 * old ones in `.old/` until `finish`. `.tools/` and daemon's home are never touched.
 */
export function swapIn(l: Layout, staging: string, oldVersion: string): Swap {
  const old = join(l.prefix, '.old', oldVersion)
  removeTree(old)
  mkdirSync(old, { recursive: true })
  const pairs = [[l.repo, 'daemon'], [l.harness, 'deepseek-harness']] as const
  const moved: Array<readonly [string, string]> = []
  try {
    for (const [live, name] of pairs) {
      move(live, join(old, name))
      moved.push([live, name])
      move(join(staging, name), live)
    }
  } catch (error) {
    restore()
    throw error
  }
  function restore(): void {
    for (const [live, name] of moved.reverse()) {
      if (existsSync(join(old, name))) {
        removeTree(live)
        move(join(old, name), live)
      }
    }
  }
  return { undo: restore, finish: () => removeTree(join(l.prefix, '.old')) }
}

/** `daemon update` for an install made from a release archive. */
export async function updateRelease(l: Layout, info: ReleaseInfo, hooks: { stop: () => Promise<boolean>, backup: () => string | null, start: () => Promise<void> }): Promise<void> {
  if (l.harness !== join(l.prefix, 'deepseek-harness')) throw new UserError('DAEMON_HARNESS points elsewhere; a release install updates only the harness beside daemon.')
  const base = releaseBase(info.repository)
  step(`Checking ${info.repository} for a newer release`)
  const latest = JSON.parse(await (await get(`${base}/${RELEASE_FILE}`)).text()) as ReleaseInfo
  if (latest.version === info.version) return say(`daemon ${info.version} is up to date.`)
  step(`Downloading daemon ${latest.version}`)
  const archive = join(l.tools, 'downloads', `daemon-${latest.version}.tar.gz`)
  await downloadArchive(base, archive)
  const staging = join(l.prefix, `.staging-${latest.version}`)
  removeTree(staging)
  extract(archive, staging)
  const wasRunning = await hooks.stop()
  const backup = hooks.backup()
  if (backup) say(`Backed up daemon's database to ${backup}`)
  const swap = swapIn(l, staging, info.version)
  try {
    // The new release's own installer: this process still runs the old code.
    step(`Installing daemon ${latest.version}`)
    run(process.execPath, [join(l.repo, 'installer', 'src', 'main.ts'), 'install'], { cwd: l.repo })
  } catch (error) {
    say(`daemon ${latest.version} did not install; putting ${info.version} back.`)
    swap.undo()
    if (backup) say(`Your data is untouched; the pre-update database copy is in ${backup}.`)
    throw error
  } finally {
    removeTree(staging)
  }
  swap.finish()
  removeTree(archive)
  say(`\ndaemon updated from ${info.version} to ${latest.version}.`)
  if (wasRunning) await hooks.start()
}

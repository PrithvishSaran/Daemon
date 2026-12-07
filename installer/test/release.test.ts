import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RELEASE_MARKER, harnessState, isReleaseHarness, wanted } from '../src/harness.ts'
import type { Layout } from '../src/layout.ts'
import { isBuildOutput } from '../src/pack.ts'
import { RELEASE_FILE, readRelease, releaseBase, swapIn } from '../src/release.ts'
import { removeTree } from '../src/tree.ts'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(removeTree))
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-release-'))
  dirs.push(dir)
  return dir
}

function file(path: string, text = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

function layoutIn(prefix: string): Layout {
  const repo = join(prefix, 'daemon')
  mkdirSync(join(repo, 'harness', 'patches'), { recursive: true })
  return { repo, prefix, harness: join(prefix, 'deepseek-harness'), tools: join(prefix, '.tools'), pin: { repository: 'x', commit: 'a'.repeat(40), pnpm: '0' } }
}

describe('removeTree', () => {
  it('deletes a tree but never what a link inside it points at', () => {
    const root = scratch()
    const precious = join(root, 'harness', 'vendor', 'cordis', 'index.js')
    file(precious, 'keep me')
    file(join(root, 'old', 'daemon', 'a.txt'))
    // pnpm's `link:` dependency: a junction on Windows, a symlink elsewhere.
    mkdirSync(join(root, 'old', 'daemon', 'node_modules', '@deepseek-ai'), { recursive: true })
    symlinkSync(join(root, 'harness', 'vendor', 'cordis'), join(root, 'old', 'daemon', 'node_modules', '@deepseek-ai', 'cordis'), 'junction')
    // A file symlink needs admin rights or Developer Mode on Windows; pnpm makes only junctions there.
    if (process.platform !== 'win32') symlinkSync(precious, join(root, 'old', 'daemon', 'linked-file.js'), 'file')
    removeTree(join(root, 'old'))
    expect(existsSync(join(root, 'old'))).toBe(false)
    expect(readFileSync(precious, 'utf8')).toBe('keep me')
  })

  it('is quiet about a path that is not there', () => {
    expect(() => removeTree(join(scratch(), 'nothing'))).not.toThrow()
  })
})

describe('release installs', () => {
  it('packs only build output: every lib/ and the web app, never node_modules', () => {
    expect(['apps/cli/lib/', 'packages/a/b/lib/', 'apps/web/dist/', 'node_modules/x/lib/', 'apps/x/node_modules/y/lib/', '.env', 'coverage/'].map(isBuildOutput))
      .toEqual([true, true, true, false, false, false, false])
  })

  it('takes a harness with its marker and no .git as built, and refuses a mismatched one', () => {
    const l = layoutIn(scratch())
    mkdirSync(l.harness)
    expect(harnessState(l)).toBe('developer')
    writeFileSync(join(l.harness, RELEASE_MARKER), JSON.stringify(wanted(l)))
    expect(isReleaseHarness(l.harness)).toBe(true)
    expect(harnessState(l)).toBe('current')
    writeFileSync(join(l.harness, RELEASE_MARKER), JSON.stringify({ ...wanted(l), commit: 'b'.repeat(40) }))
    expect(harnessState(l)).toBe('stale')
  })

  it('reads release.json only outside a git checkout', () => {
    const l = layoutIn(scratch())
    expect(readRelease(l.repo)).toBeNull()
    writeFileSync(join(l.repo, RELEASE_FILE), JSON.stringify({ version: 'v1', repository: 'o/r', harness: wanted(l) }))
    expect(readRelease(l.repo)?.version).toBe('v1')
    mkdirSync(join(l.repo, '.git'))
    expect(readRelease(l.repo)).toBeNull()
  })

  it('finds the newest release on GitHub unless a mirror is named', () => {
    expect(releaseBase('o/r', {})).toBe('https://github.com/o/r/releases/latest/download')
    expect(releaseBase('o/r', { DAEMON_RELEASE_URL: 'http://127.0.0.1:8765/' })).toBe('http://127.0.0.1:8765')
  })

  it('swaps both folders in, and can put the old ones back', () => {
    const prefix = scratch()
    const l = layoutIn(prefix)
    file(join(l.repo, 'v.txt'), 'old')
    file(join(l.harness, 'v.txt'), 'old')
    file(join(prefix, '.tools', 'node', 'keep.txt'))
    const staging = join(prefix, '.staging-v2')
    file(join(staging, 'daemon', 'v.txt'), 'new')
    file(join(staging, 'deepseek-harness', 'v.txt'), 'new')

    const swap = swapIn(l, staging, 'v1')
    expect(readFileSync(join(l.repo, 'v.txt'), 'utf8')).toBe('new')
    expect(readFileSync(join(l.harness, 'v.txt'), 'utf8')).toBe('new')
    swap.undo()
    expect(readFileSync(join(l.repo, 'v.txt'), 'utf8')).toBe('old')
    expect(readFileSync(join(l.harness, 'v.txt'), 'utf8')).toBe('old')
    expect(existsSync(join(prefix, '.tools', 'node', 'keep.txt'))).toBe(true)
  })

  it('drops the old release once the new one is in', () => {
    const prefix = scratch()
    const l = layoutIn(prefix)
    file(join(l.harness, 'v.txt'), 'old')
    const staging = join(prefix, '.staging-v2')
    file(join(staging, 'daemon', 'v.txt'), 'new')
    file(join(staging, 'deepseek-harness', 'v.txt'), 'new')
    swapIn(l, staging, 'v1').finish()
    expect(existsSync(join(prefix, '.old'))).toBe(false)
    expect(readFileSync(join(l.harness, 'v.txt'), 'utf8')).toBe('new')
  })
})

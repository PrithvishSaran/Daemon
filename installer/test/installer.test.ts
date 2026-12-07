import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePaths } from '../../packages/contract/src/paths.ts'
import { systemdUnit } from '../src/autostart.ts'
import { harnessState, patchFiles, syncHarness, wanted } from '../src/harness.ts'
import { type Layout, REPO, layout } from '../src/layout.ts'
import { appUrl } from '../src/service.ts'
import { nodeOk } from '../src/toolchain.ts'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-installer-'))
  dirs.push(dir)
  return dir
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim()

describe('installer', () => {
  it('accepts Node 24.9 and newer only', () => {
    expect(['24.9.0', '24.22.2', '25.0.0'].map(v => nodeOk(v))).toEqual([true, true, true])
    expect(['24.8.9', '22.22.2'].map(v => nodeOk(v))).toEqual([false, false])
  })

  it('finds the harness beside the repo unless DAEMON_HARNESS says otherwise', () => {
    expect(layout({}).harness).toBe(join(REPO, '..', 'deepseek-harness'))
    expect(layout({ DAEMON_HARNESS: '/x/h' }).harness).toBe('/x/h')
    expect(layout({}).pin.commit).toMatch(/^[0-9a-f]{40}$/)
  })

  it('ships one patch per harness commit, without a personal author', () => {
    const files = patchFiles(REPO)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) expect(readFileSync(file, 'utf8')).toMatch(/^From: daemon <daemon@localhost>$/m)
  })

  it('clones the pin, applies the patches, and leaves a checkout it did not make alone', () => {
    const root = scratch()
    const upstream = join(root, 'upstream')
    mkdirSync(upstream)
    git(upstream, 'init', '-q', '-b', 'main')
    writeFileSync(join(upstream, 'a.txt'), 'one\n')
    git(upstream, 'add', '.')
    git(upstream, 'commit', '-q', '-m', 'base')
    const base = git(upstream, 'rev-parse', 'HEAD')
    writeFileSync(join(upstream, 'a.txt'), 'two\n')
    git(upstream, 'commit', '-q', '-am', 'our change')
    const repo = join(root, 'daemon')
    mkdirSync(join(repo, 'harness', 'patches'), { recursive: true })
    git(upstream, 'format-patch', '-q', '-o', join(repo, 'harness', 'patches'), `${base}..HEAD`)

    const l: Layout = { repo, prefix: root, harness: join(root, 'deepseek-harness'), tools: join(root, '.tools'), pin: { repository: upstream, commit: base, pnpm: '0' } }
    expect(harnessState(l)).toBe('missing')
    expect(syncHarness(l)).toBe(true)
    expect(readFileSync(join(l.harness, 'a.txt'), 'utf8')).toBe('two\n')
    expect(harnessState(l)).toBe('current')
    expect(syncHarness(l)).toBe(false)

    writeFileSync(join(repo, 'harness', 'patches', '0002-more.patch'), '')
    expect(wanted(l).patches).not.toBe(JSON.parse(readFileSync(join(l.harness, '.git', 'daemon-harness.json'), 'utf8')).patches)
    expect(harnessState(l)).toBe('stale')

    rmSync(join(l.harness, '.git', 'daemon-harness.json'))
    expect(harnessState(l)).toBe('developer')
    expect(syncHarness(l)).toBe(false)
  })

  it('reads the app link of the latest host start from its log', () => {
    const home = scratch()
    const paths = resolvePaths({ DAEMON_HOME: home })
    mkdirSync(paths.logDir, { recursive: true })
    expect(appUrl(paths)).toBeNull()
    writeFileSync(join(paths.logDir, 'host.log'), 'x\ndsh web: http://127.0.0.1:3090/?token=old\nmore\ndsh web: http://127.0.0.1:3090/?token=new\n')
    expect(appUrl(paths)).toBe('http://127.0.0.1:3090/?token=new')
    expect(appUrl(paths, 10_000)).toBeNull()
  })

  it('quotes paths in the systemd unit', () => {
    expect(systemdUnit('/opt/my daemon/supervisor/src/main.ts', '/opt/my daemon')).toContain(`ExecStart="${process.execPath}" "/opt/my daemon/supervisor/src/main.ts"`)
  })
})

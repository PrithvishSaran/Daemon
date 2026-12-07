import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handsPaths } from '@daemon/contract'
import { describe, expect, it, onTestFinished } from 'vitest'
import { gitLine } from '../../kernel/src/watches/probes.ts'
import { powershellPath, shellArgv, watchCommand } from '../src/exec.ts'

const posix = process.platform !== 'win32'

function home() {
  const root = mkdtempSync(join(tmpdir(), 'daemon-shell-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const paths = handsPaths(root)
  mkdirSync(paths.homesDir, { recursive: true })
  return { root, paths }
}

describe('the hands shell (HANDS_SHELL)', () => {
  it('is Windows PowerShell without a profile on Windows and /bin/sh -c elsewhere', () => {
    expect(shellArgv('echo hi', 'win32')).toEqual([powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'echo hi']])
    expect(shellArgv('echo hi', 'linux')).toEqual(['/bin/sh', ['-c', 'echo hi']])
  })

  it.skipIf(!posix)('runs sh with the scrubbed environment, its own TMPDIR, and the exit code', async () => {
    const { root, paths } = home()
    process.env.DAEMON_TEST_SECRET = 'must-not-pass'
    onTestFinished(() => { delete process.env.DAEMON_TEST_SECRET })
    const r = await watchCommand(paths, { op: 'watch', watchId: 'w', cwd: root, command: 'echo "secret=${DAEMON_TEST_SECRET:-none} id=$DAEMON_WATCH_ID tmp=$TMPDIR"; pwd; exit 3', timeoutSeconds: 30 })
    expect(r.exitCode).toBe(3)
    expect(r.output).toContain(`secret=none id=w tmp=${join(paths.homesDir, 'watches', 'tmp')}`)
    expect(r.output).toContain(root)
  })

  it('a check or probe runs Corepack from the shared seeded cache', async () => {
    const { root, paths } = home()
    mkdirSync(paths.corepackDir, { recursive: true })
    const show = posix ? 'echo "corepack=$COREPACK_HOME prompt=$COREPACK_ENABLE_DOWNLOAD_PROMPT"' : 'Write-Output "corepack=$env:COREPACK_HOME prompt=$env:COREPACK_ENABLE_DOWNLOAD_PROMPT"'
    const r = await watchCommand(paths, { op: 'watch', watchId: 'w', cwd: root, command: show, timeoutSeconds: 60 })
    expect(r.output).toContain(`corepack=${paths.corepackDir} prompt=0`)
  })

  it.skipIf(!posix)('a time limit kills the whole process group, background children included', async () => {
    const { root, paths } = home()
    const pidFile = join(root, 'child.pid')
    const r = await watchCommand(paths, { op: 'watch', watchId: 'w', cwd: root, command: `sleep 60 & echo $! > ${pidFile}; wait`, timeoutSeconds: 1 })
    expect(r).toMatchObject({ timedOut: true, exitCode: null })
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it.skipIf(!posix)('the sh git probe lines: days of uncommitted work, and of unpushed commits against an upstream', async () => {
    const { root, paths } = home()
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@x', ...args], { cwd })
    const origin = join(root, 'origin.git')
    const site = join(root, 'site')
    mkdirSync(site)
    execFileSync('git', ['init', '--quiet', '--bare', origin])
    git(site, 'init', '--quiet')
    writeFileSync(join(site, 'a.txt'), 'a')
    git(site, 'add', '--all')
    git(site, 'commit', '--quiet', '-m', 'one', '--date', '2026-01-01T00:00:00Z')
    git(site, 'remote', 'add', 'origin', origin)
    git(site, 'push', '--quiet', '-u', 'origin', 'HEAD')
    const run = async (check: string) => (await watchCommand(paths, { op: 'watch', watchId: 'w', cwd: site, command: gitLine(check, 'linux'), timeoutSeconds: 30 })).output.trim()

    expect(await run('uncommitted-age')).toBe('0')
    expect(await run('unpushed-age')).toBe('0')
    writeFileSync(join(site, 'b.txt'), 'b')
    // The last commit's committer date is now; a dirty tree reports whole days since it.
    expect(await run('uncommitted-age')).toBe('0')
    git(site, 'add', '--all')
    execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@x', 'commit', '--quiet', '-m', 'two'], { cwd: site, env: { ...process.env, GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } })
    const days = Math.floor((Date.now() / 1000 - Date.parse('2026-01-01T00:00:00Z') / 1000) / 86400)
    expect(await run('unpushed-age')).toBe(String(days))
    expect(existsSync(join(paths.homesDir, 'watches', 'tmp'))).toBe(true)
  })
})

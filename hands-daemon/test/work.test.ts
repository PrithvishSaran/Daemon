import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HandsRequestSchema, WORK_BASE_REF, handsPaths, newKey } from '@daemon/contract'
import { HandsClient } from '@daemon/core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Children } from '../src/children.ts'
import { HandsServer } from '../src/server.ts'

const TICKET = '01a1bcde-0000-7000-8000-0000000000a1'

async function rig() {
  const root = mkdtempSync(join(tmpdir(), 'daemon-hands-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }))
  const paths = handsPaths(root)
  for (const dir of [paths.homesDir, paths.ticketsDir, paths.profilesDir, join(paths.keyFile, '..')]) mkdirSync(dir, { recursive: true })
  const key = newKey()
  const server = await HandsServer.listen(paths.pipeName, key, new Children(paths, { command: process.execPath, args: [], cwd: root }, 1))
  writeFileSync(paths.keyFile, key)
  onTestFinished(() => server.close())
  const client = await HandsClient.connect(paths)
  onTestFinished(() => client.close())
  return { root, paths, client }
}

describe('reads on the machine that has the files', () => {
  it('measure takes a kind and a path, never a command; it measures layout, endpoints, disk and file age here', async () => {
    expect(HandsRequestSchema.safeParse({ op: 'measure', kind: 'layout', path: 'C:\\x', command: 'whoami' }).success).toBe(false)
    expect(HandsRequestSchema.safeParse({ op: 'measure', kind: 'shell', path: 'C:\\x' }).success).toBe(false)
    const { root, client } = await rig()
    const site = join(root, 'site')
    mkdirSync(join(site, '.git'), { recursive: true })
    writeFileSync(join(site, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    writeFileSync(join(site, 'pnpm-lock.yaml'), '')
    writeFileSync(join(site, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/web.git\n')
    writeFileSync(join(site, '.git', 'packed-refs'), '0123 refs/remotes/origin/main\n')
    expect(await client.measure('layout', site)).toMatchObject({ layout: { vcs: 'git', packageManager: 'pnpm' }, declared: [{ line: 'pnpm install' }, { line: 'pnpm run test' }] })
    expect(await client.measure('endpoints', site)).toMatchObject({ github: { repo: 'acme/web' } })
    expect(await client.measure('disk', site)).toEqual({ freeGb: expect.any(Number) })
    expect(await client.measure('file-age', join(site, 'package.json'))).toEqual({ hours: expect.any(Number) })
    expect(await client.measure('file-age', join(site, 'gone'))).toBeNull()
  })

  it('the work folder is made, located, committed and observed by the hands daemon; the brain only passes the string back', async () => {
    const { root, paths, client } = await rig()
    const plain = join(root, 'owner-plain')
    mkdirSync(plain)
    writeFileSync(join(plain, 'notes.txt'), 'one\n')
    const work = await client.workPrepare({ ticketId: TICKET, campaign: false, workspace: { attached: plain, mode: 'copy', name: 'n-a1' }, maxMb: 50 })
    expect(work).toBe(await client.workLocate(TICKET))
    expect(existsSync(join(work, 'notes.txt'))).toBe(true)
    writeFileSync(join(work, 'notes.txt'), 'two\n')
    const commit = await client.workCommit({ ticketId: TICKET, leg: 1, name: 'n-a1', attached: plain })
    expect(commit).toMatchObject({ repository: false, changed: true, patchFile: join(paths.sessionsDir, 'n-a1.patch') })
    expect(await client.workObserve(TICKET, 'no-such-session')).toEqual({ commands: [], limits: [], missing: [] })
  })

  it('a copy of an owner repository works for a worker principal that does not own it (git safe.directory)', async () => {
    const { root, paths, client } = await rig()
    const repo = join(root, 'owner-repo')
    mkdirSync(repo)
    writeFileSync(join(repo, 'README.md'), 'hi\n')
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', ...args], { cwd: repo, stdio: 'pipe' })
    git('init', '--quiet')
    git('add', '--all')
    git('commit', '--quiet', '-m', 'one')
    writeFileSync(join(repo, 'README.md'), 'hi again\n')
    git('commit', '--quiet', '-am', 'two')
    const head = git('rev-parse', 'HEAD').toString().trim()
    // As if every repository belonged to another account; the worker's own copy is trusted here because
    // in real life the worker principal owns it. Only the clone of the owner's repository stays foreign.
    const own = join(paths.ticketsDir, TICKET, 'work').replaceAll('\\', '/')
    const env = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: own }
    Object.assign(process.env, env)
    onTestFinished(() => { for (const name of Object.keys(env)) delete process.env[name] })
    const work = await client.workPrepare({ ticketId: TICKET, campaign: false, workspace: { attached: repo, mode: 'copy', name: 'n-r1' }, maxMb: 50 })
    expect(existsSync(join(work, 'README.md'))).toBe(true)
    // The work starts at the clone's HEAD, not at the repository's first commit: a result diffs from here.
    expect(execFileSync('git', ['rev-parse', WORK_BASE_REF], { cwd: work, encoding: 'utf8' }).trim()).toBe(head)
  })

  it('an exec dies with the connection that asked for it', async () => {
    const { paths, client } = await rig()
    const work = await client.workPrepare({ ticketId: TICKET, campaign: false, workspace: { attached: null, mode: null, name: 'n-a1' }, maxMb: 50 })
    const marker = join(work, 'still-running.txt')
    const later = process.platform === 'win32'
      ? `Start-Sleep -Seconds 4; Set-Content -Path '${marker}' -Value x`
      : `sleep 4; echo x > '${marker}'`
    const asker = await HandsClient.connect(paths)
    void asker.exec({ ticketId: TICKET, cwd: work, command: later, timeoutSeconds: 60 }).catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 1500))
    asker.close()
    await new Promise(resolve => setTimeout(resolve, 5000))
    expect(existsSync(marker)).toBe(false)
  }, 20_000)
})

describe('a leg log read in chunks', () => {
  it('each chunk is the asked range; past the end is empty; size is the whole file', async () => {
    const { logChunk } = await import('../src/work.ts')
    const root = mkdtempSync(join(tmpdir(), 'daemon-hands-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }))
    const paths = handsPaths(root)
    const dir = join(paths.homesDir, TICKET, 'sessions', 'ws', 'sess-1')
    mkdirSync(dir, { recursive: true })
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256))
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), bytes)
    const read = (offset: number, max: number) => logChunk(paths, TICKET, 'sess-1', offset, max)
    expect(read(0, 300)).toEqual({ chunk: bytes.subarray(0, 300).toString('base64'), size: 1000 })
    expect(read(900, 300)).toEqual({ chunk: bytes.subarray(900).toString('base64'), size: 1000 })
    expect(read(1000, 300)).toEqual({ chunk: '', size: 1000 })
    expect(read(5000, 300)).toEqual({ chunk: '', size: 1000 })
  })
})

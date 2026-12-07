import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HandsClient } from '@daemon/core'
import { describe, expect, it, onTestFinished } from 'vitest'
import { offer, withdraw } from '../src/commands.ts'
import { readSite } from '../src/files.ts'
import { AGENT, brain, eventually, relayOn, site, bothLinked } from './rig.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=o', '-c', 'user.email=o@x', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim()

/** The owner's repository on the site machine, outside both daemon homes. */
function ownerRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'daemon-owner-')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  const repo = join(dir, 'web')
  mkdirSync(repo)
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  git(repo, 'init', '--quiet', '--initial-branch=main')
  git(repo, 'add', '--all')
  git(repo, 'commit', '--quiet', '-m', 'start')
  return repo
}

async function setup() {
  const b = await brain()
  const s = await site(b, 'laptop', { agent: AGENT })
  const repo = ownerRepo()
  offer(s.paths, { folder: repo, name: 'web', write: false })
  const link = await s.start()
  await bothLinked(b, link)
  return { b, s, repo, link }
}

describe('folders a site offers', () => {
  it('test 15: /adopt laptop:web offers copy only; a direct request is refused; a copy-mode result names the site, the changes and the fetch command, and the checkout is untouched', async () => {
    const { b, repo } = await setup()
    // The form a Ticket names the folder by, which the Desk reads from daemon_status section "sites".
    expect(await b.command('sites', '')).toMatch(/- laptop: linked; .*folders: laptop:web \(.+, copy only\)/)
    await b.command('adopt', 'laptop:web')
    const card = b.adapter.sent.at(-1)!
    expect(card.text).toMatch(/^Site web: .* on laptop \(offered read-only/)
    expect((card.buttons ?? []).map(x => x.label)).toEqual(['On a copy', 'Ask each time'])
    const r = await relayOn(b)
    await expect(r.request('Change it directly', { folder: 'laptop:web', folderMode: 'direct' })).rejects.toThrow(/offered read-only/)
    await expect(r.request('Use another folder', { folder: 'laptop:other' })).rejects.toThrow(/does not offer a folder named other/)
    const head = git(repo, 'rev-parse', 'HEAD')
    const ticketId = await r.request('Write the notes [write]', { folder: 'laptop:web' })
    await eventually(() => r.stage(ticketId) === 'ready', 30_000)
    const result = b.read<{ text: string }>("SELECT text FROM outbox_items WHERE ticket_id = ? AND purpose = 'result'", ticketId)[0]!.text
    expect(result).toContain('on laptop: 1 file changed')
    const fetch = /run on laptop in .*: (git fetch "[^"]+" HEAD:daemon\/[0-9a-f]{6})/.exec(result)
    expect(fetch).not.toBeNull()
    // Nothing acted on the owner's repository; the owner pulls the result.
    expect([git(repo, 'rev-parse', 'HEAD'), git(repo, 'status', '--porcelain')]).toEqual([head, ''])
    const [, where, branch] = /git fetch "([^"]+)" HEAD:(\S+)/.exec(fetch![1]!)!
    git(repo, 'fetch', '--quiet', where!, `HEAD:${branch}`)
    expect(git(repo, 'show', `${branch}:result.txt`)).toBe('written by the worker')
  }, 60_000)

  it('the site itself refuses a folder it did not offer, direct mode on a read-only offer, and a path outside its offers', async () => {
    const { b, repo } = await setup()
    const hands = await HandsClient.connect({ pipeName: b.paths.sitesPipeName, keyFile: b.paths.rpcKeyFile, site: 'laptop' })
    onTestFinished(() => hands.close())
    const ticketId = '01a1bcde-0000-7000-8000-0000000000b1'
    const other = ownerRepo()
    await expect(hands.workPrepare({ ticketId, campaign: false, workspace: { attached: other, mode: 'copy', name: 'n-b1' }, maxMb: 50 })).rejects.toThrow(/not-offered: .* is not a folder this machine offers/)
    await expect(hands.workPrepare({ ticketId, campaign: false, workspace: { attached: repo, mode: 'direct', name: 'n-b1' }, maxMb: 50 })).rejects.toThrow(/offered read-only: copy mode only/)
    await expect(hands.measure('disk', other)).rejects.toThrow(/not inside a folder this machine offers/)
    expect(await hands.measure('layout', repo)).toMatchObject({ layout: { vcs: 'git' } })
  }, 30_000)

  it('an offer or a withdrawal made while the link runs reaches the brain without a restart, and the hands guard follows it', async () => {
    const { b, s, link } = await setup()
    const docs = ownerRepo()
    const granted: string[] = []
    const lines = offer(s.paths, { folder: docs, name: 'docs', write: false }, (path) => { granted.push(path); return { ok: true } })
    expect(granted).toEqual([docs])
    expect(lines.at(-1)).toBe('The running site link tells the brain within seconds: ask daemon for work in laptop:docs.')
    link.offersChanged(readSite(s.paths).folders)
    await eventually(async () => /folders: laptop:web \(.+\), laptop:docs \(.+, copy only\)/.test(await b.command('sites', '')), 15_000)
    const hands = await HandsClient.connect({ pipeName: b.paths.sitesPipeName, keyFile: b.paths.rpcKeyFile, site: 'laptop' })
    onTestFinished(() => hands.close())
    expect(await hands.measure('layout', docs)).toMatchObject({ layout: { vcs: 'git' } })

    expect(withdraw(s.paths, 'docs', () => ({ ok: true }))[0]).toMatch(/^Withdrew docs \(/)
    link.offersChanged(readSite(s.paths).folders)
    await eventually(async () => !(await b.command('sites', '')).includes('laptop:docs'), 15_000)
    const again = await HandsClient.connect({ pipeName: b.paths.sitesPipeName, keyFile: b.paths.rpcKeyFile, site: 'laptop' })
    onTestFinished(() => again.close())
    await expect(again.measure('disk', docs)).rejects.toThrow(/not inside a folder this machine offers/)
    expect(() => withdraw(s.paths, 'docs')).toThrow('no folder named docs is offered (offered: web)')
  }, 60_000)

  it('test 10: a command watch on a sleeping site records no run and says it cannot run; it runs once when the site is back', async () => {
    const { b, s, link } = await setup()
    await b.command('adopt', 'laptop:web')
    mkdirSync(join(b.paths.osHome, 'watches'), { recursive: true })
    writeFileSync(join(b.paths.osHome, 'watches', 'web-hello.md'), ['---', 'id: web-hello', 'timing: { kind: every, minutes: 15 }', 'site: web', 'probe: { kind: command, run: "git status --porcelain" }', '---', ''].join('\n'))
    b.advance(1)
    await eventually(() => b.read("SELECT 1 FROM watches WHERE watch_id = 'web-hello'").length === 1)
    await link.stop('sleeping')
    await eventually(() => b.read("SELECT 1 FROM site_links WHERE closed_at IS NOT NULL").length === 1)
    b.advance(16)
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(b.read("SELECT 1 FROM watch_runs WHERE watch_id = 'web-hello'")).toHaveLength(0)
    expect(await b.command('watches', '')).toMatch(/- web-hello: ok; cannot run: laptop offline since \d\d:\d\d \(asleep\)/)
    b.advance(16)
    const back = await s.start()
    await bothLinked(b, back)
    await relayOn(b)
    await eventually(() => b.read("SELECT 1 FROM watch_runs WHERE watch_id = 'web-hello'").length === 1, 15_000)
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(b.read<{ result: string }>("SELECT result FROM watch_runs WHERE watch_id = 'web-hello'")).toEqual([{ result: 'ok' }])
  }, 60_000)
})

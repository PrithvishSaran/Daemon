import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handsPaths, resultBranch } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { prepareWork } from '@daemon/hands-daemon/work'
import { boot, cleanups, until } from './harness.ts'

/** A throwaway folder outside the daemon home, removed after the test. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-owner-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim()

/** An owner project next to the daemon home, and Policy allowing it. */
async function project(rig: Awaited<ReturnType<typeof boot>>, kind: 'git' | 'plain') {
  const root = scratch()
  const folder = join(root, kind)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'README.md'), 'hello\n')
  if (kind === 'git') {
    git(folder, 'init', '--quiet', '--initial-branch=main')
    git(folder, '-c', 'user.name=o', '-c', 'user.email=o@x', 'add', '--all')
    git(folder, '-c', 'user.name=o', '-c', 'user.email=o@x', 'commit', '--quiet', '-m', 'start')
  }
  const { policy } = await rig.client.call('policy.current', {})
  await rig.client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, attachRoots: [root] } }, author: 'test', reason: 'attach roots' })
  return realpathSync.native(folder)
}

describe('Ticket work folders', () => {
  it('a file sent with the request is in the worker\'s folder before its first step; the result zip holds what the work made, not the unchanged file', async () => {
    const rig = await boot()
    const sent = join(rig.paths.receivedDir, 'fake-r1')
    mkdirSync(sent, { recursive: true })
    writeFileSync(join(sent, 'data.csv'), 'a,b\n1,2\n')
    const { ticketId } = await rig.request('Use the sent file [write]', { files: [join(sent, 'data.csv')] })
    await rig.relay.start()
    cleanups.push(() => rig.relay.stop())
    await until(() => rig.stage(ticketId) === 'ready')
    const work = join(rig.hands.ticketsDir, ticketId, 'work')
    expect(readFileSync(join(work, 'data.csv'), 'utf8')).toBe('a,b\n1,2\n')
    expect(existsSync(join(work, 'result.txt'))).toBe(true)
    const [result] = rig.read<{ text: string }>("SELECT text FROM outbox_items WHERE ticket_id = ? AND purpose = 'result'", ticketId)
    expect(result!.text).toMatch(/\.zip attached \(1 file\)/)
    expect(rig.read('SELECT 1 FROM ledger WHERE kind = ? AND subject = ?', 'ticket.files-placed', ticketId)).toHaveLength(1)
  })


  it('an attached git folder: the worker works on a clone without a remote; the result lands on a branch, the owner\'s checkout untouched', async () => {
    const rig = await boot()
    const folder = await project(rig, 'git')
    const { ticketId } = await rig.request('Add a result file [write]', { folder, folderMode: 'copy' })
    await rig.relay.start()
    cleanups.push(() => rig.relay.stop())
    await until(() => rig.stage(ticketId) === 'ready')

    const view = rig.kernel.gateway.tickets.view(ticketId)
    const branch = resultBranch(ticketId)
    expect(view.workspace).toMatchObject({ attached: folder, delivered: `branch ${branch} in ${folder}` })
    expect(git(folder, 'show', `${branch}:result.txt`)).toBe('written by the worker')
    expect(git(folder, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(existsSync(join(folder, 'result.txt'))).toBe(false)
    const work = join(rig.hands.ticketsDir, ticketId, 'work')
    expect(git(work, 'remote')).toBe('')
    expect(realpathSync.native(join(rig.hands.sessionsDir, view.workspace.name))).toBe(realpathSync.native(work))
    const [result] = rig.read<{ text: string }>("SELECT text FROM outbox_items WHERE ticket_id = ? AND purpose = 'result'", ticketId)
    expect(result!.text).toContain(`Result: branch ${branch} in ${folder}.`)
    // Short-loop test 1: the leg started with a brief for the folder's site, recorded with what it showed.
    const [brief] = rig.read<{ session: string, role: string, fact_ids: string, site: string }>(
      'SELECT b.session, b.role, b.fact_ids, s.name AS site FROM leg_briefs b JOIN sites s ON s.site_id = b.site_id WHERE b.ticket_id = ?', ticketId)
    expect(brief).toMatchObject({ session: 'leg-1', role: 'worker', site: 'git' })
    expect(JSON.parse(brief!.fact_ids)).not.toEqual([])
    expect(rig.read('SELECT dsh_session_id FROM legs WHERE ticket_id = ? AND dsh_session_id IS NOT NULL', ticketId)).toHaveLength(1)
  })

  it('an attached plain folder is copied in without its links; the result is a patch next to the session folder', async () => {
    const rig = await boot()
    const folder = await project(rig, 'plain')
    const outside = scratch()
    writeFileSync(join(outside, 'key.txt'), 'secret')
    symlinkSync(outside, join(folder, 'escape'), 'junction')
    const { ticketId } = await rig.request('Add a result file [write]', { folder, folderMode: 'copy' })
    await rig.relay.start()
    cleanups.push(() => rig.relay.stop())
    await until(() => rig.stage(ticketId) === 'ready')

    const view = rig.kernel.gateway.tickets.view(ticketId)
    const patch = join(rig.hands.sessionsDir, `${view.workspace.name}.patch`)
    expect(view.workspace.delivered).toBe(`patch ${patch} (apply in ${folder} with git apply)`)
    expect(readFileSync(patch, 'utf8')).toContain('+written by the worker')
    const work = join(rig.hands.ticketsDir, ticketId, 'work')
    expect(existsSync(join(work, 'README.md'))).toBe(true)
    expect(existsSync(join(work, 'escape'))).toBe(false)
    expect(existsSync(join(folder, 'result.txt'))).toBe(false)
  })

  it('without a folder a Ticket gets a new one, found by name under sessions/', async () => {
    const rig = await boot()
    const { ticketId } = await rig.request('Draft the notes [write]')
    await rig.relay.start()
    cleanups.push(() => rig.relay.stop())
    await until(() => rig.stage(ticketId) === 'ready')
    const view = rig.kernel.gateway.tickets.view(ticketId)
    expect(view.workspace).toMatchObject({ attached: null, delivered: null })
    expect(readFileSync(join(rig.hands.sessionsDir, view.workspace.name, 'result.txt'), 'utf8')).toBe('written by the worker\n')
  })

  // POSIX only: a 0600 file on an ACL'd folder masks out the brain's read entry (Windows ACLs have no mask).
  it.runIf(process.platform !== 'win32')('a file the worker created 0600 is readable by the group once the leg ends, so the brain can hand it over', async () => {
    const rig = await boot()
    const { ticketId } = await rig.request('Draft the notes [private]')
    await rig.relay.start()
    cleanups.push(() => rig.relay.stop())
    await until(() => rig.stage(ticketId) === 'ready')
    const view = rig.kernel.gateway.tickets.view(ticketId)
    expect(statSync(join(rig.hands.sessionsDir, view.workspace.name, 'private.txt')).mode & 0o040).toBe(0o040)
  })

  it('a plain folder over attachMaxMb is refused before anything is copied', () => {
    const dir = scratch()
    const big = join(dir, 'big')
    mkdirSync(big, { recursive: true })
    writeFileSync(join(big, 'blob.bin'), Buffer.alloc(2 * 1_048_576))
    const hands = handsPaths(join(dir, 'hands'))
    const request = { op: 'work-prepare', ticketId: '01a1bcde-0000-7000-8000-000000000001', campaign: false, workspace: { name: 'n', attached: big, mode: 'copy' }, maxMb: 1 } as const
    expect(() => prepareWork(hands, request)).toThrow(/2 MB, more than Policy tickets.attachMaxMb \(1\)/)
  })
})

describe('working in the attached folder directly', () => {
  it('without a mode the owner is asked; "Work in it directly" runs the worker in the folder itself, changes in place, nothing delivered', async () => {
    const rig = await boot()
    const folder = await project(rig, 'git')
    const { ticketId } = await rig.request('Add a result file [write]', { folder })
    await rig.relay.start()
    cleanups.push(() => rig.relay.stop())
    expect(rig.stage(ticketId)).toBe('waiting-person')
    const [ask] = rig.read<{ text: string, buttons: string }>("SELECT text, buttons FROM outbox_items WHERE ticket_id = ? AND purpose = 'question'", ticketId)
    expect(ask!.text).toContain(`uses ${folder}. Work in it directly`)
    const buttons = JSON.parse(ask!.buttons) as Array<{ id: string, label: string }>
    expect(buttons.map(b => b.label)).toEqual(['Work in it directly', 'Work on a copy'])
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(rig.read('SELECT 1 FROM legs WHERE ticket_id = ?', ticketId)).toEqual([])

    const owner = rig.read<{ person_id: string }>("SELECT person_id FROM persons WHERE class = 'owner'")[0]!.person_id
    expect(rig.kernel.gateway.questions.pressButton(buttons[0]!.id, owner, 'fake:eli')).toBe('answered')
    await until(() => rig.stage(ticketId) === 'ready')

    const view = rig.kernel.gateway.tickets.view(ticketId)
    expect(view.workspace).toMatchObject({ attached: folder, mode: 'direct', delivered: null })
    expect(readFileSync(join(folder, 'result.txt'), 'utf8')).toBe('written by the worker\n')
    expect(git(folder, 'branch', '--list', 'daemon/*')).toBe('')
    expect(git(folder, 'status', '--short')).toBe('?? result.txt')
    expect(realpathSync.native(join(rig.hands.sessionsDir, view.workspace.name))).toBe(folder)
    const [result] = rig.read<{ text: string }>("SELECT text FROM outbox_items WHERE ticket_id = ? AND purpose = 'result'", ticketId)
    expect(result!.text).not.toContain('Result:')
  })

  it('a campaign in place needs a git folder: a plain one is refused before any work, and the folder is left alone', () => {
    const dir = scratch()
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    const hands = handsPaths(join(dir, 'hands'))
    const request = { op: 'work-prepare', ticketId: '01a1bcde-0000-7000-8000-000000000002', campaign: true, workspace: { name: 'n', attached: plain, mode: 'direct' as 'direct' | null }, maxMb: 500 } as const
    expect(() => prepareWork(hands, request)).toThrow(/a campaign works in a git repository/)
    expect(existsSync(join(plain, '.git'))).toBe(false)
    expect(() => prepareWork(hands, { ...request, campaign: false, workspace: { ...request.workspace, mode: null } })).toThrow(/has not chosen/)
  })
})

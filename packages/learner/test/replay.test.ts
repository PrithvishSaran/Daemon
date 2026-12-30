import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isHoldout } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { fileCheck } from '../../relay/test/fixtures/shell-checks.ts'
import { boot, cleanups, until } from '../../relay/test/harness.ts'
import { freeze, type Replay, runArm } from '../src/replay.ts'

const git = (args: string[], cwd: string) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim()

/** A small repository frozen as a bare clone, like `freeze` leaves it. */
function frozenRepo(dir: string): { repoPath: string, baseCommit: string } {
  const src = join(dir, 'src')
  mkdirSync(src, { recursive: true })
  git(['init', '--quiet'], src)
  writeFileSync(join(src, 'README.md'), '# demo\n')
  git(['add', '.'], src)
  git(['commit', '--quiet', '-m', 'start'], src)
  const repoPath = join(dir, 'repo.git')
  execFileSync('git', ['clone', '--quiet', '--bare', src, repoPath], { stdio: 'pipe' })
  return { repoPath, baseCommit: git(['rev-parse', 'HEAD'], src) }
}

const ANSWER_CHECK = (expect: string) => [{ id: 'answer', command: process.platform === 'win32' ? 'Get-Content answer.txt' : 'cat answer.txt', expectExit: 0, expectOutput: expect, timeoutSeconds: 60 }]
const SKILL = { name: 'the-answer', description: 'What to write in answer.txt.', body: 'Write the answer file with ANSWER=42 as its only content.' }

/** Every memory, baton and Ticket table, and the library folder: what a replay must never touch. */
function fingerprint(read: <T>(sql: string) => T[], osHome: string): string {
  const tables = read<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'mem_%' OR name LIKE 'baton_%' OR name IN ('tickets', 'legs', 'leg_reports', 'checks', 'skills', 'candidates', 'book_inbox'))").map(t => t.name).sort()
  const rows = tables.map(t => `${t}:${JSON.stringify(read(`SELECT * FROM "${t}"`))}`)
  const library = join(osHome, 'library')
  const files = existsSync(library) ? readdirSync(library, { recursive: true }).map(String).sort().map(f => `${f}:${existsSync(join(library, f)) ? 'x' : ''}`) : []
  return createHash('sha256').update([...rows, ...files].join('\n')).digest('hex')
}

describe('replay arms', () => {
  it('the with arm sees the candidate as a project skill and passes; the without arm fails; neither leaves a trace', async () => {
    const { client, read, paths, hands } = await boot()
    const dir = mkdtempSync(join(paths.dshHome, 'replay-src-'))
    const { repoPath, baseCommit } = frozenRepo(dir)
    const replay: Replay = { site: 'demo', taskClass: 'campaign', replayId: 'r1', request: 'Write the answer to answer.txt. [own:7] [check-scope]', repoPath, baseCommit, checks: ANSWER_CHECK('42') }
    const before = fingerprint(read, paths.osHome)
    const spendBefore = read<{ n: number }>('SELECT COUNT(*) AS n FROM spend')[0]!.n
    const deps = { kernel: client, hands, broker: (await brokerOf(client)), endpoints: await client.call('hands.endpoints', {}) }

    const withSkill = await runArm(deps, replay, SKILL, { effort: 'medium', minutes: 1, model: 'gpt-6.1-sol' })
    expect(withSkill).toMatchObject({ passed: true, checks: [{ id: 'answer', exitCode: 0, met: true }] })
    const without = await runArm(deps, replay, null, { effort: 'medium', minutes: 1, model: 'gpt-6.1-sol' })
    expect(without).toMatchObject({ passed: false, checks: [{ id: 'answer', met: false, output: expect.stringContaining('7') }] })

    await expect(runArm(deps, { ...replay, request: '[interrupt]' }, null, { effort: 'medium', minutes: 1, model: 'gpt-6.1-sol' }))
      .rejects.toThrow('Replay interrupted: cancelled')
    expect(fingerprint(read, paths.osHome)).toBe(before)
    expect(readdirSync(hands.ticketsDir)).toEqual([])
    expect(readdirSync(hands.homesDir)).toEqual([])
    // Each arm's model request was metered to the learner, with no Ticket.
    expect(read('SELECT role, ticket_id, model FROM spend').slice(spendBefore)).toEqual(Array(2).fill({ role: 'learner', ticket_id: null, model: 'gpt-6.1-sol' }))
  }, 60_000)

  it('freezes the task baseline of an existing repo, even with earlier history', async () => {
    const { client, hands, paths } = await boot()
    const work = join(hands.ticketsDir, 'demo', 'work')
    mkdirSync(work, { recursive: true })
    git(['init', '--quiet'], work)
    for (const msg of ['unrelated history', 'start', 'solution']) {
      git(['commit', '--quiet', '--allow-empty', '-m', msg], work)
      if (msg === 'start') git(['update-ref', 'refs/daemon/base', 'HEAD'], work)
    }
    let base = ''
    const kernel = { call: async (_: string, args: { baseCommit: string }) => {
      base = args.baseCommit
      return { replayId: 'demo' }
    } } as unknown as typeof client
    const { policy } = await client.call('policy.current', {})
    await freeze({ kernel, hands }, join(paths.osHome, 'learn'), { ticketId: 'demo', title: 'test', request: 'test', taskClass: 'campaign', checks: [] }, policy.learner)
    expect(base).toBe(git(['rev-parse', 'HEAD~1'], work))
  })

  it('a finished campaign becomes a replay source; freeze keeps a bare clone of its first commit, held out by hash', async () => {
    const { client, relay, request, read, stage, paths, hands } = await boot()
    const { ticketId } = await request('Build the two files', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready', 60_000)
    await relay.stop()

    const { sources } = await client.call('learner.replaySources', { max: 5 })
    expect(sources).toEqual([expect.objectContaining({ ticketId, taskClass: 'campaign', checks: [expect.objectContaining({ id: 'files', command: fileCheck('t1.txt'), expectOutput: 'True' })] })])
    expect(sources[0]!.request).toContain('Done when: It is done')
    const { policy } = await client.call('policy.current', {})
    const learnDir = join(paths.osHome, 'learn')
    const replayId = await freeze({ kernel: client, hands }, learnDir, sources[0]!, policy.learner)
    const [row] = read<{ replay_id: string, holdout: number, repo_path: string, base_commit: string, project: string }>('SELECT replay_id, holdout, repo_path, base_commit, project FROM replays')
    // No site on this Ticket: the worktree's folder name stands (a site's Ticket gets the site's name).
    expect(row).toMatchObject({ replay_id: replayId, holdout: isHoldout(ticketId, 0.2) ? 1 : 0, project: 'work' })
    expect(row!.repo_path.includes(join('learn', 'eval'))).toBe(row!.holdout === 1)
    expect(readFileSync(join(row!.repo_path, 'HEAD'), 'utf8')).toMatch(/^ref: /)
    expect(execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: row!.repo_path }).toString().trim()).toBe(row!.base_commit)
    expect((await client.call('learner.replaySources', { max: 5 })).sources).toEqual([])
    await expect(client.call('learner.replayAdd', { ticketId, baseCommit: row!.base_commit, repoPath: row!.repo_path, project: 'p', holdout: row!.holdout === 1 })).rejects.toThrow(/not a replay source/)
  }, 90_000)
})

/** The harness's broker is private to its relay; tests build their own over the same fake upstream. */
async function brokerOf(client: Parameters<typeof runArm>[0]['kernel']) {
  const { ModelBroker } = await import('@daemon/broker')
  const { createServer } = await import('node:http')
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 } } })}\n\n`)
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))
  const broker = new ModelBroker({ kernel: client, grant: async () => ({ token: 'real', accountId: 'acct' }), upstream: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` })
  await broker.start()
  cleanups.push(() => broker.stop())
  return broker
}

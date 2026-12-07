import { mkdirSync, writeFileSync } from 'node:fs'
import { FakeAdapter } from '@daemon/adapter-fake'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { batonTools } from '@daemon/hands-baton'
import { afterEach, describe, expect, it } from 'vitest'
import { openWriter } from '../src/db/open-writer.ts'
import { startKernel } from '../src/kernel.ts'
import { Campaign, CampaignRefused } from '../src/tickets/campaign.ts'
import { tempHome } from './helpers.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function read<T>(paths: DaemonPaths, sql: string, ...params: Array<string | number>): T[] {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

const contract = {
  criteria: [
    { id: 'tests', text: 'The test suite passes', check: { kind: 'command', command: 'pnpm test' }, covers: [0] },
    { id: 'readme', text: 'The README explains setup', check: { kind: 'rubric', rubric: 'A newcomer can follow it' } },
  ],
}

/** A kernel with one campaign and one quick Ticket from the owner, and a worker bearer for each. */
async function boot() {
  const paths = tempHome()
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const adapter = new FakeAdapter()
  const kernel = await startKernel({ paths, adapters: [adapter], tickMs: 50 })
  let stopped = false
  const stop = async () => {
    if (!stopped) await kernel.stop()
    stopped = true
  }
  cleanups.push(stop)
  const client = await KernelClient.connectTo(paths)
  cleanups.push(() => client.close())
  const endpoints = await client.call('hands.endpoints', {})
  const ticket = async (cls: 'campaign' | 'quick', text: string) => {
    const before = read(paths, "SELECT 1 FROM triggers WHERE gate_result = 'explicit'").length
    adapter.receive({ from: 'eli', text })
    await eventually(() => read(paths, "SELECT 1 FROM triggers WHERE gate_result = 'explicit'").length === before + 1)
    const triggerId = read<{ trigger_id: string }>(paths, 'SELECT trigger_id FROM triggers ORDER BY rowid DESC LIMIT 1')[0]!.trigger_id
    const { ticketId } = await client.call('tickets.create', { triggerId, class: cls, title: `${cls} work`, scope: 'Build the small CLI described in the thread.', criteria: [{ text: 'It works' }] })
    const { bearer } = await client.call('hands.mint', { ticketId, leg: 1 })
    return { ticketId, bearer }
  }
  return { paths, kernel, client, endpoints, ticket, stop }
}

const tool = (tools: ReturnType<typeof batonTools>, name: string) => {
  const found = tools.find(t => t.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return (args: Record<string, unknown>) => found.execute(args, { signal: AbortSignal.timeout(5000) })
}

describe('campaign baton: contract, task ledger, passes guard', () => {
  it('the planner proposes a contract and tasks; a re-proposal replaces the unsigned revision; the view shows both', async () => {
    const { client, endpoints, ticket } = await boot()
    const { ticketId, bearer } = await ticket('campaign', 'Please build the CLI as a campaign.')
    const tools = batonTools({ url: endpoints.batonUrl, bearer }, 'campaign')
    const flat = { criteria: [{ id: 'tests', text: 'The test suite passes', kind: 'command', command: 'pnpm test', covers: [0] }, { id: 'readme', text: 'The README explains setup', kind: 'rubric', rubric: 'A newcomer can follow it' }] }
    expect(await tool(tools, 'baton_contract_propose')(flat)).toMatchObject({ rev: 1 })
    expect(await tool(tools, 'baton_contract_propose')({ ...flat, init: 'pnpm install' })).toMatchObject({ rev: 1 })
    expect(await tool(tools, 'baton_task_add')({ title: 'Scaffold the CLI', priority: 1, criteria: ['tests'] })).toEqual({ taskId: 't1' })
    expect(await tool(tools, 'baton_task_add')({ title: 'Write the README' })).toEqual({ taskId: 't2' })
    expect(await tool(tools, 'baton_task_evidence')({ taskId: 't1', evidence: ['pnpm test: 3 passed'] })).toEqual({ taskId: 't1' })

    const view = await client.call('campaign.view', { ticketId })
    expect(view.contract).toMatchObject({ rev: 1, signed: false, body: { init: 'pnpm install', criteria: [{ id: 'tests', check: { kind: 'command', command: 'pnpm test', expectExit: 0 } }, { id: 'readme' }] } })
    expect(view.tasks.map(t => [t.taskId, t.priority, t.passes, t.source, t.evidence])).toEqual([['t1', 1, false, 'planner', ['pnpm test: 3 passed']], ['t2', 3, false, 'planner', []]])
    const read = await tool(tools, 'baton_read')({}) as { contract: unknown, tasks: unknown[] }
    expect(read.tasks).toHaveLength(2)
    expect(read.contract).toMatchObject({ rev: 1, signed: false })
  })

  it('no worker path sets passes: the field is refused and ledgered, tools never offer it, quick Tickets have no ledger', async () => {
    const { paths, endpoints, ticket } = await boot()
    const { bearer } = await ticket('campaign', 'Please build the CLI as a campaign.')
    const quick = await ticket('quick', 'Please also rename the folder.')
    const post = (b: string, path: string, body: unknown) => fetch(`${endpoints.batonUrl}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${b}` }, body: JSON.stringify(body) })

    expect((await post(bearer, 'task', { title: 'Sneaky', passes: true })).status).toBe(400)
    expect((await post(bearer, 'evidence', { taskId: 't1', evidence: ['ok'], passes: true })).status).toBe(400)
    expect((await post(bearer, 'contract', { criteria: [{ id: 'x', text: 'nothing', check: { kind: 'command', command: 'exit 0' } }], passes: true })).status).toBe(400)
    expect((await post(bearer, 'contract', { criteria: [{ id: 'dup', text: 'one', check: { kind: 'rubric', rubric: 'fine' } }, { id: 'dup', text: 'two', check: { kind: 'rubric', rubric: 'fine' } }] })).status).toBe(400)
    expect((await post(quick.bearer, 'task', { title: 'Not a campaign' })).status).toBe(400)
    expect(read(paths, 'SELECT COUNT(*) AS n FROM baton_tasks')).toEqual([{ n: 0 }])
    expect(read(paths, 'SELECT COUNT(*) AS n FROM baton_contracts')).toEqual([{ n: 0 }])
    expect(read<{ n: number }>(paths, "SELECT COUNT(*) AS n FROM ledger WHERE kind = 'baton.refused'")[0]!.n).toBe(5)

    const offered = JSON.stringify([...batonTools({ url: 'x', bearer: 'y' }, 'campaign'), ...batonTools({ url: 'x', bearer: 'y' })].map(t => t.parameters))
    expect(offered).not.toContain('passes')
  })

  it('passes is settable only through the checker path; a signed contract is frozen (even against a direct write)', async () => {
    const { paths, endpoints, ticket, stop } = await boot()
    const { ticketId, bearer } = await ticket('campaign', 'Please build the CLI as a campaign.')
    const tools = batonTools({ url: endpoints.batonUrl, bearer }, 'campaign')
    await tool(tools, 'baton_contract_propose')({ criteria: [{ id: 'tests', text: 'The test suite passes', kind: 'command', command: 'pnpm test', covers: [0] }] })
    await tool(tools, 'baton_task_add')({ title: 'Scaffold the CLI' })
    await stop()

    const db = openWriter(paths.dbPath)
    cleanups.push(() => db.close())
    const campaign = new Campaign(db, () => new Date())
    expect(() => db.prepare('UPDATE baton_tasks SET passes = 1').run()).toThrow(/only the checker sets passes/)
    expect(() => db.prepare("UPDATE baton_tasks SET passes = 1, checked_by = 'worker'").run()).toThrow(/only the checker sets passes/)

    const { rev, sha256 } = campaign.contract(ticketId)!
    expect(() => campaign.sign(ticketId, rev, 'not-the-hash', 'c1')).toThrow(CampaignRefused)
    campaign.sign(ticketId, rev, sha256, 'c1')
    expect(campaign.contract(ticketId)).toMatchObject({ signed: true })
    expect(() => campaign.proposeContract(ticketId, 2, contract)).toThrow(/signed and frozen/)
    expect(() => db.prepare("UPDATE baton_contracts SET contract = '{}'").run()).toThrow(/frozen/)
    expect(() => db.prepare('DELETE FROM baton_contracts').run()).toThrow(/frozen/)

    expect(campaign.markPassing(ticketId, 'c1')).toBe(1)
    expect(campaign.tasks(ticketId)).toMatchObject([{ taskId: 't1', passes: true }])
  })

  it('the sign-off: a checker bearer reaches only its verdict, a worker never; code judges and signs the contract it reviewed', async () => {
    const { paths, client, endpoints, ticket } = await boot()
    const { ticketId, bearer } = await ticket('campaign', 'Please build the CLI as a campaign.')
    const tools = batonTools({ url: endpoints.batonUrl, bearer }, 'campaign')
    await tool(tools, 'baton_contract_propose')({ criteria: [{ id: 'tests', text: 'The test suite passes', kind: 'command', command: 'pnpm test', covers: [0] }] })
    await tool(tools, 'baton_task_add')({ title: 'Scaffold the CLI' })
    await tool(tools, 'baton_handoff')({ status: 'continue', summary: 'Planned.' })
    const { legId } = await client.call('legs.start', { ticketId, sessionId: 'leg-1' })
    await client.call('legs.end', { legId, ended: 'idle', rounds: 1 })
    const { checks } = await client.call('checks.pending', {})
    expect(checks).toEqual([{ checkId: expect.any(String), ticketId, kind: 'signoff', local: true }])
    expect(kernelStage(paths, ticketId)).toBe('checking')

    const { input, bearer: checker } = await client.call('checks.start', { checkId: checks[0]!.checkId })
    expect(input).toMatchObject({ kind: 'signoff', contract: { rev: 1 }, tasks: [{ taskId: 't1' }] })
    expect(JSON.stringify(input)).not.toMatch(/Planned\.|progress/)
    const post = (b: string, path: string, body: unknown) => fetch(`${endpoints.batonUrl}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${b}` }, body: JSON.stringify(body) })
    expect((await post(checker, 'handoff', { status: 'done', summary: 'x' })).status).toBe(403)
    expect((await post(checker, 'read', {})).status).toBe(403)
    expect((await post(bearer, 'task', { title: 'After the leg' })).status).toBe(401)
    const { bearer: worker } = await client.call('hands.mint', { ticketId, leg: 2 })
    expect((await post(worker, 'verdict', { items: [{ criterion: 'tests', result: 'pass', evidence: 'x' }] })).status).toBe(403)
    expect((await post(checker, 'verdict', { items: [{ criterion: 'tests', result: 'maybe', evidence: 'x' }] })).status).toBe(400)
    const verdictTool = tool(batonTools({ url: endpoints.batonUrl, bearer: checker }, 'checker'), 'checker_verdict')
    expect(await verdictTool({ items: [{ criterion: 'tests', result: 'pass', evidence: 'a fair test', reproductionCommand: 'pnpm test', reproductionObserved: 'passed' }] })).toEqual({ stored: true })
    expect((await client.call('checks.verdict', { checkId: checks[0]!.checkId })).verdict?.items[0]).toMatchObject({ reproduction: { command: 'pnpm test', observed: 'passed' } })

    expect(await client.call('checks.complete', { checkId: checks[0]!.checkId, head: 'abc', code: [], reproductions: [] })).toEqual({ result: 'pass', stage: 'queued' })
    expect((await client.call('campaign.view', { ticketId })).contract).toMatchObject({ signed: true })
    expect(read(paths, "SELECT kind FROM ledger WHERE kind = 'contract.signed'")).toHaveLength(1)
    expect((await post(checker, 'verdict', { items: [{ criterion: 'tests', result: 'pass', evidence: 'x' }] })).status).toBe(401)
  })

  it('baton_run: only a signed command criterion runs; the relay claims it once; the answer is judged by its threshold', async () => {
    const { client, endpoints, ticket } = await boot()
    const { ticketId, bearer } = await ticket('campaign', 'Please build the CLI as a campaign.')
    const tools = batonTools({ url: endpoints.batonUrl, bearer }, 'campaign')
    const post = (b: string, path: string, body: unknown) => fetch(`${endpoints.batonUrl}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${b}` }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() as Record<string, unknown> }))
    await tool(tools, 'baton_contract_propose')({ criteria: [
      { id: 'tests', text: 'The test suite passes', kind: 'command', command: 'pnpm test', expectOutput: 'passed', covers: [0] },
      { id: 'readme', text: 'The README explains setup', kind: 'rubric', rubric: 'A newcomer can follow it' },
    ] })
    await tool(tools, 'baton_task_add')({ title: 'Scaffold the CLI' })
    expect(await post(bearer, 'run', { criterion: 'tests' })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/signed contract/) } })
    await tool(tools, 'baton_handoff')({ status: 'continue', summary: 'Planned.' })
    const { legId } = await client.call('legs.start', { ticketId, sessionId: 'leg-1' })
    await client.call('legs.end', { legId, ended: 'idle', rounds: 1 })
    const { checks } = await client.call('checks.pending', {})
    const { bearer: checker } = await client.call('checks.start', { checkId: checks[0]!.checkId })
    await post(checker, 'verdict', { items: [{ criterion: 'tests', result: 'pass', evidence: 'fair' }, { criterion: 'readme', result: 'pass', evidence: 'fair' }] })
    await client.call('checks.complete', { checkId: checks[0]!.checkId, head: 'abc', code: [], reproductions: [] })

    const { bearer: worker } = await client.call('hands.mint', { ticketId, leg: 2 })
    expect(await post(worker, 'run', { criterion: 'readme' })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not a command criterion.*command criteria: tests/) } })
    expect(await post(worker, 'run', {})).toMatchObject({ status: 400 })
    expect((await post(checker, 'run', { criterion: 'tests' })).status).toBe(401)

    // What the relay does each tick: claim the waiting runs.
    const claim = async () => {
      for (let i = 0; i < 250; i++) {
        const { runs } = await client.call('runs.claim', { max: 4 })
        if (runs.length > 0) return runs
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error('no run to claim')
    }
    const passing = post(worker, 'run', { criterion: 'tests' })
    const claimed = await claim()
    expect(claimed).toEqual([{ runId: expect.any(String), ticketId, criterion: 'tests', command: 'pnpm test', timeoutSeconds: 240 }])
    expect((await client.call('runs.claim', { max: 4 })).runs).toEqual([])
    expect(await post(worker, 'run', { criterion: 'tests' })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/already in progress/) } })
    expect(await client.call('runs.complete', { runId: claimed[0]!.runId, exitCode: 0, output: '12 passed', timedOut: false })).toEqual({ answered: true })
    expect(await passing).toEqual({ status: 200, body: { run: { criterion: 'tests', command: 'pnpm test', exitCode: 0, output: '12 passed', timedOut: false }, passes: true } })

    // Exit 0 without the expected output does not meet the criterion; a host failure is a 504 with the reason.
    const silent = post(worker, 'run', { criterion: 'tests' })
    const again = await claim()
    await client.call('runs.complete', { runId: again[0]!.runId, exitCode: 0, output: 'nothing', timedOut: false })
    expect((await silent).body).toMatchObject({ passes: false })
    const broken = post(worker, 'run', { criterion: 'tests' })
    const third = await claim()
    await client.call('runs.complete', { runId: third[0]!.runId, error: 'hands daemon unreachable' })
    expect(await broken).toMatchObject({ status: 504, body: { error: 'the run failed to start: hands daemon unreachable' } })
  })

  it('context keeper calls: compactions count per leg and reset at the Policy count; the latest flush reaches the next leg', async () => {
    const { client, endpoints, ticket } = await boot()
    const { ticketId, bearer } = await ticket('campaign', 'Please build the CLI as a campaign.')
    const post = (b: string, path: string, body: unknown) => fetch(`${endpoints.batonUrl}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${b}` }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }))
    expect(await post(bearer, 'compacted', {})).toEqual({ status: 200, body: { count: 1, reset: false } })
    expect(await post(bearer, 'compacted', {})).toEqual({ status: 200, body: { count: 2, reset: true } })
    const { bearer: leg2 } = await client.call('hands.mint', { ticketId, leg: 2 })
    expect(await post(leg2, 'compacted', {})).toEqual({ status: 200, body: { count: 1, reset: false } })

    expect((await post(bearer, 'flush', { text: '' })).status).toBe(400)
    const flush = tool(batonTools({ url: endpoints.batonUrl, bearer }, 'campaign'), 'baton_flush')
    await flush({ text: 'Decided: commander for args. Half-done: t2 needs tests.' })
    await flush({ text: 'Decided: commander for args. t2 done; next t3.' })
    expect((await client.call('campaign.view', { ticketId })).memoryFlush).toBe('Decided: commander for args. t2 done; next t3.')
  })
})

function kernelStage(paths: DaemonPaths, ticketId: string): string {
  return read<{ stage: string }>(paths, "SELECT CASE WHEN EXISTS (SELECT 1 FROM checks WHERE ticket_id = ? AND ended_at IS NULL) THEN 'checking' ELSE 'other' END AS stage", ticketId)[0]!.stage
}

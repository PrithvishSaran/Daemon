import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Relay, campaignPrompt } from '../src/relay.ts'
import { fileCheck } from './fixtures/shell-checks.ts'
import { boot, cleanups, until } from './harness.ts'

describe('campaign legs', () => {
  it('planner leg 0: a fresh git worktree, contract and task ledger proposed, then the sign-off check opens and no leg runs', async () => {
    const { kernel, client, relay, request, read, stage, hands } = await boot()
    const { ticketId } = await request('Build the two files', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'checking')

    const view = await client.call('campaign.view', { ticketId })
    expect(view.contract).toMatchObject({ rev: 1, signed: false, body: { criteria: [{ id: 'files', covers: [0] }] } })
    expect(view.tasks.map(t => [t.taskId, t.passes, t.source])).toEqual([['t1', false, 'planner'], ['t2', false, 'planner']])
    // Worker legs run at the Policy's worker effort, set through ACP before the first prompt.
    expect(view.progressTail).toEqual(['planned at effort medium'])
    expect(read('SELECT kind, after_leg, contract_rev FROM checks WHERE ticket_id = ?', ticketId)).toEqual([{ kind: 'signoff', after_leg: 1, contract_rev: 1 }])
    expect(existsSync(join(hands.ticketsDir, ticketId, 'work', '.git'))).toBe(true)
    // The ack names the work; nothing else went out (a campaign's done is the checker's to declare).
    expect(read<{ purpose: string }>('SELECT purpose FROM outbox_items WHERE ticket_id = ?', ticketId).map(r => r.purpose)).toEqual(['ack'])
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(kernel.gateway.tickets.view(ticketId).legs).toBe(1)
  })

  it('concurrency: campaigns use at most maxLegs; the reserved slot keeps an explicit request from waiting', async () => {
    const { relay, request, stage } = await boot({ maxLegs: 1, reservedSlots: 1 })
    const a = await request('Long campaign A [sleep]', { class: 'campaign' })
    const b = await request('Long campaign B [sleep]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(a.ticketId) === 'running')
    const quick = await request('Rename the notes file')
    await until(() => stage(quick.ticketId) === 'ready')
    expect(stage(b.ticketId)).toBe('queued')
    // The quick leg's stage turns ready inside its last RPC; the relay forgets it just after.
    await until(() => relay.active.length === 1)
    expect(relay.active).toEqual([a.ticketId])
    expect(stage(b.ticketId)).toBe('queued')
  })

  it('the leg cap parks the campaign with one alert', async () => {
    const { client, relay, request, read, stage, kernel } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, campaignMaxLegs: 2 } }, author: 'test', reason: 'leg cap' })
    const { ticketId } = await request('Never plans [noplan]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'parked')
    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ reason: 'budget-legs', legs: 2 })
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'alert'").map(r => r.text)).toEqual(['Paused "Never plans [noplan]": it used its 2 legs without finishing. Reply on its thread to let it continue.'])
  })

  it('a host restart ends the running leg as interrupted, not a crash; the next leg gets the restart note', async () => {
    const { client, relay, request, stage, kernel, hands, paths } = await boot()
    const { ticketId } = await request('Long campaign [sleep]', { class: 'campaign' })
    await relay.start()
    await until(() => stage(ticketId) === 'running')
    await relay.stop()
    expect(kernel.gateway.tickets.view(ticketId).lastReport).toMatchObject({ status: 'interrupted' })

    // An orphan the kernel still thinks is running (the host died hard) is ended the same way at start.
    const orphan = await client.call('legs.start', { ticketId, sessionId: 'leg-orphan' })
    const next = new Relay({ kernel: client, hands, broker: (relay as unknown as { deps: { broker: never } }).deps.broker, dbPath: paths.dbPath, maxLegs: 0, tickMs: 50, pollMs: 100, endpoints: await client.call('hands.endpoints', {}) })
    await next.start()
    await next.stop()
    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ stage: 'queued', legs: 2, lastReport: { status: 'interrupted', summary: 'the host restarted during the leg' } })
    expect(orphan.number).toBe(2)
    // runLeg treats `interrupted` like a crash for the ritual: the next leg is told to check state first.
    const { ticket } = await client.call('tickets.get', { ticketId })
    expect(campaignPrompt(ticket, await client.call('campaign.view', { ticketId }), [], { leg: 3, restarted: true })).toContain('The previous attempt was interrupted.')
  })

  it('a leg that ends while the kernel is down tells the kernel how it ended once it is back', async () => {
    const { client, relay, request, stopKernel, startKernelAgain, children } = await boot({ maxLegs: 1 })
    client.onReconnect(() => relay.kernelRestarted())
    const { ticketId } = await request('Waits for the kernel [sleep]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => relay.active.includes(ticketId))
    await new Promise(resolve => setTimeout(resolve, 500))
    await stopKernel()
    await client.call('health', {}).catch(() => {})
    // The worker dies while the kernel is away: the leg ends `crashed` and its end cannot be told yet.
    children.killAll()
    await new Promise(resolve => setTimeout(resolve, 1500))
    const next = await startKernelAgain()
    await until(() => next.gateway.tickets.view(ticketId).lastReport !== null)
    // Which of the worker's two signals (stdio closed, process exited) comes first is a race; neither is the kernel's.
    expect(next.gateway.tickets.view(ticketId).lastReport).toMatchObject({ status: 'crashed', summary: expect.stringMatching(/the worker process exited|ACP connection closed/) })
  }, 30_000)

  it('after a kernel restart the relay uses the new kernel\'s endpoints and closes a leg whose end it never heard', async () => {
    const { client, relay, request, restartKernel } = await boot({ maxLegs: 0 })
    client.onReconnect(() => relay.kernelRestarted())
    const { ticketId } = await request('Long campaign [sleep]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    const endpoints = () => ({ ...(relay as unknown as { deps: { endpoints: object } }).deps.endpoints })
    const before = endpoints()
    // The new kernel keeps the ports; a stale value proves the relay asks it again all the same.
    Object.assign((relay as unknown as { deps: { endpoints: object } }).deps.endpoints, { batonUrl: 'http://127.0.0.1:9/baton' })
    await client.call('legs.start', { ticketId, sessionId: 'leg-lost' })

    const next = await restartKernel()
    await until(() => next.gateway.tickets.view(ticketId).lastReport?.status === 'interrupted')
    expect(endpoints()).toEqual(await client.call('hands.endpoints', {}))
    expect(endpoints()).toEqual(before)
  })

  it('a whole campaign: planner, signed contract, a leg per task, code-first verdict, result, tasks passing by the checker, spot audit', async () => {
    const { client, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, checker: { ...policy.tickets.checker, spotAuditEvery: 1 } } }, author: 'test', reason: 'audit every campaign' })
    const { ticketId } = await request('Build the two files', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready', 60_000)

    const checks = read<{ kind: string, result: string, report: string, audit: number, head: string }>('SELECT kind, result, report, audit, head FROM checks WHERE ticket_id = ? ORDER BY opened_at', ticketId)
    expect(checks.map(c => [c.kind, c.result, c.audit])).toEqual([['signoff', 'pass', 0], ['verdict', 'pass', 1]])
    const report = JSON.parse(checks[1]!.report) as { code: Array<{ command: string, output: string }>, verdict: { items: Array<{ evidence: string }> }, judgement: { criteria: unknown[] } }
    // Code ran the contract command in the worktree before the checker; the checker ran at high effort.
    expect(report.code).toEqual([expect.objectContaining({ criterion: 'files', command: fileCheck('t1.txt'), exitCode: 0, output: expect.stringContaining('True') })])
    expect(report.verdict.items[0]!.evidence).toBe('looked at effort high')
    expect(checks[1]!.head).toMatch(/^[0-9a-f]{40}$/)
    expect(read('SELECT task_id, passes, checked_by IS NOT NULL AS checked FROM baton_tasks WHERE ticket_id = ? ORDER BY task_id', ticketId)).toEqual([{ task_id: 't1', passes: 1, checked: 1 }, { task_id: 't2', passes: 1, checked: 1 }])
    expect(read<{ n: number }>('SELECT COUNT(*) AS n FROM legs WHERE ticket_id = ?', ticketId)[0]!.n).toBe(3)
    const out = read<{ purpose: string, severity: string, text: string, attachments: string | null }>('SELECT purpose, severity, text, attachments FROM outbox_items WHERE ticket_id = ? ORDER BY rowid', ticketId)
    expect(out.map(o => [o.purpose, o.severity])).toEqual([['ack', 'next'], ['result', 'next'], ['result', 'digest']])
    // The work was made from scratch on this machine, so its files go out with the result.
    expect(out[1]!.text).toMatch(/^Done: Build the two files\. Did t2\. The checker passed all 1 contract criteria\. Result: Build-the-two-files\.zip attached \(2 files\)\.$/)
    expect(JSON.parse(out[1]!.attachments!)).toEqual([{ path: expect.stringMatching(/\.zip$/), name: 'Build-the-two-files.zip' }])
    expect(out[2]!.text).toMatch(/^Spot check: the checker passed "Build the two files"/)
    expect(read("SELECT role, revoked_at IS NOT NULL AS revoked FROM leg_bearers WHERE ticket_id = ? AND role = 'checker'", ticketId)).toEqual([{ role: 'checker', revoked: 1 }, { role: 'checker', revoked: 1 }])
  }, 90_000)

  it('task → campaign upgrade: with no budget cap the upgraded Ticket parks and the owner is asked first', async () => {
    const { client, kernel, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, taskMaxRounds: 2 } }, author: 'test', reason: 'short task' })
    const { ticketId } = await request('Iterate on the files [rounds]', { class: 'task' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'parked', 60_000)

    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ class: 'campaign', budgetPct: null })
    expect(read("SELECT kind, reason FROM ticket_events WHERE ticket_id = ? AND kind IN ('notice', 'park')", ticketId)).toEqual([
      { kind: 'notice', reason: 'upgraded to campaign: the task used its 2 rounds with work left' }, { kind: 'park', reason: 'upgrade' },
    ])
    const alerts = read<{ text: string }>('SELECT text FROM outbox_items WHERE idempotency_key = ?', `alert:upgrade:${ticketId}`)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]!.text).toMatch(/needs more than a task .* no budget cap\. Reply on its thread to let it continue\.$/)
    expect(read<{ n: number }>('SELECT COUNT(*) AS n FROM legs WHERE ticket_id = ?', ticketId)[0]!.n).toBe(1)
  }, 90_000)

  it('task → campaign upgrade: with a budget, a task still saying continue at its round cap becomes a campaign over its own baton and work', async () => {
    const { client, kernel, relay, request, read, stage, hands } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, caps: { ...policy.caps, perTicketPct: 5 }, tickets: { ...policy.tickets, taskMaxRounds: 2 } }, author: 'test', reason: 'short task with a budget' })
    const { ticketId } = await request('Iterate on the files [rounds]', { class: 'task' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready', 60_000)

    expect(kernel.gateway.tickets.view(ticketId)).toMatchObject({ class: 'campaign', maxRounds: policy.tickets.campaignMaxLegs })
    const reports = read<{ status: string, rounds: number }>('SELECT status, rounds FROM leg_reports WHERE ticket_id = ? ORDER BY rowid', ticketId)
    // Leg 1 is the task (two rounds in one session); leg 2 plans; one leg per task; the checker passes it.
    expect(reports).toEqual([{ status: 'continue', rounds: 2 }, { status: 'continue', rounds: 1 }, { status: 'continue', rounds: 1 }, { status: 'done', rounds: 1 }])
    expect(read("SELECT kind, reason FROM ticket_events WHERE ticket_id = ? AND kind IN ('notice', 'park')", ticketId)).toEqual([{ kind: 'notice', reason: 'upgraded to campaign: the task used its 2 rounds with work left' }])
    expect(read<{ n: number }>("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'ticket.upgraded' AND subject = ?", ticketId)[0]!.n).toBe(1)
    expect(read<{ kind: string, result: string }>('SELECT kind, result FROM checks WHERE ticket_id = ? ORDER BY opened_at', ticketId).map(c => [c.kind, c.result])).toEqual([['signoff', 'pass'], ['verdict', 'pass']])
    expect(read<{ text: string }>('SELECT text FROM outbox_items WHERE idempotency_key = ?', `alert:upgrade:${ticketId}`)[0]!.text).toMatch(/continues as a larger job, up to \d+ legs of \d+ minutes, within its budget of 5 weekly-%\.$/)
    // The task's leftover file is in the campaign's base commit; no question went out on the Ticket's thread.
    const work = join(hands.ticketsDir, ticketId, 'work')
    const base = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim()
    expect(execFileSync('git', ['ls-tree', '--name-only', base], { cwd: work, encoding: 'utf8' }).split(/\r?\n/)).toContain('draft.txt')
    expect(read<{ purpose: string }>('SELECT purpose FROM outbox_items WHERE ticket_id = ? ORDER BY rowid', ticketId).map(o => o.purpose)).toEqual(['ack', 'result'])

    // The panel's Ticket timeline shows the whole story in order: upgrade, contract, tasks, checks, result.
    const { steps } = await client.call('panel.trace', { query: ticketId })
    const texts = steps.map(s => `${s.kind}: ${s.text}`)
    const at = (pattern: RegExp) => texts.findIndex(t => pattern.test(t))
    const order = [
      /^event: notice by relay: upgraded to campaign/, /^contract: leg 2 proposed contract revision 1: files$/, /^task: t1 added by the planner in leg 2/,
      /^check: sign-off check of contract revision 1: pass/, /^check: verdict check of contract revision 1: pass at [0-9a-f]{8}, 1 code run\(s\)/,
      /^outbox: result/,
    ].map(at)
    expect(order.every(i => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    // The verdict and the passes it sets are one transaction: their steps may come in either order.
    const passes = at(/^task: t2 passes \(check:/)
    expect(passes > order[3]! && passes < order[5]!).toBe(true)
    // The sign is in the sign-off check's own transaction, so it may share that step's timestamp.
    const signed = at(/^contract: contract revision 1 signed by check:/)
    expect(signed > order[2]! && signed < order[4]!).toBe(true)
  }, 90_000)

  it('baton_run: a build leg proves its task through the host, which runs the signed criterion in the worktree', async () => {
    const { relay, request, read, stage } = await boot()
    const { ticketId } = await request('Build the two files [run]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready', 60_000)
    // t1 was written before its run; its file check holds from then on.
    expect(read<{ task_id: string, evidence: string }>('SELECT task_id, evidence FROM baton_tasks WHERE ticket_id = ? ORDER BY task_id', ticketId).map(t => [t.task_id, JSON.parse(t.evidence)])).toEqual([
      ['t1', ['baton_run files: exit 0, passes true, output True']],
      ['t2', ['baton_run files: exit 0, passes true, output True']],
    ])
    expect(read<{ n: number }>("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'baton.run' AND subject = ?", ticketId)[0]!.n).toBe(2)
  }, 90_000)

  it('code overrides a checker pass; findings become tasks and a note; the same failure with no new commit parks the campaign', async () => {
    const { kernel, relay, request, read, stage } = await boot()
    const { ticketId } = await request('Build the files [codefail]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'parked', 60_000)

    expect(kernel.gateway.tickets.view(ticketId).reason).toBe('check-loop')
    const verdicts = read<{ result: string, report: string }>("SELECT result, report FROM checks WHERE ticket_id = ? AND kind = 'verdict' ORDER BY opened_at", ticketId)
    expect(verdicts.map(v => v.result)).toEqual(['fail', 'fail'])
    expect((JSON.parse(verdicts[0]!.report) as { judgement: { criteria: Array<{ reason: string }> } }).judgement.criteria[0]!.reason).toBe(`\`${fileCheck('never.txt')}\`: exit 0, output lacks "True" (the checker said pass; code decides)`)
    expect(read<{ title: string }>("SELECT title FROM baton_tasks WHERE ticket_id = ? AND source = 'checker'", ticketId).map(t => t.title)[0]).toMatch(/^Fix files: /)
    expect(read<{ actor: string }>("SELECT actor FROM book_inbox WHERE actor LIKE 'checker:%'").length).toBeGreaterThanOrEqual(2)
    expect(read("SELECT 1 FROM baton_tasks WHERE ticket_id = ? AND passes = 1", ticketId)).toEqual([])
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'alert'").map(a => a.text)).toEqual([expect.stringMatching(/the checker failed files again with no new commit/)])
    expect(read("SELECT 1 FROM outbox_items WHERE purpose = 'result'")).toEqual([])
  }, 90_000)

  it('a rubric pass without a reproduction, or with one that fails, is a fail', async () => {
    const { relay, request, read } = await boot()
    const none = await request('Write it well [rubric] [norepro]', { class: 'campaign' })
    const bad = await request('Write it nicely [rubric] [badrepro]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    const verdictOf = (ticketId: string) => read<{ report: string }>("SELECT report FROM checks WHERE ticket_id = ? AND kind = 'verdict' AND result IS NOT NULL ORDER BY opened_at LIMIT 1", ticketId)
    await until(() => verdictOf(none.ticketId).length === 1 && verdictOf(bad.ticketId).length === 1, 60_000)
    const tone = (ticketId: string) => (JSON.parse(verdictOf(ticketId)[0]!.report) as { judgement: { criteria: Array<{ criterion: string, result: string, reason: string }> } }).judgement.criteria.find(c => c.criterion === 'tone')
    expect(tone(none.ticketId)).toMatchObject({ result: 'fail', reason: 'a pass without a reproduction' })
    expect(tone(bad.ticketId)).toMatchObject({ result: 'fail', reason: 'the reproduction `exit 1` did not reproduce' })
  }, 90_000)

  it('the host dies during leg 3 of a 6-task campaign while messages arrive; nothing is lost and no task is redone', async () => {
    const { client, adapter, kernel, relay, request, read, stage, hands, paths } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, gateway: { ...policy.gateway, host: { ...policy.gateway.host, restartAckAfterSeconds: 5 } } }, author: 'test', reason: 'fast restart ack' })
    const { ticketId } = await request('Build six files [six] [interrupt3]', { class: 'campaign' })
    await relay.start()
    await until(() => kernel.gateway.tickets.view(ticketId).legs === 3 && stage(ticketId) === 'running', 60_000)
    await relay.stop()

    // While the host is down: a follow-up on the campaign's thread and a new request.
    const before = Date.now()
    adapter.receive({ from: 'eli', text: 'also mention the footer' })
    const question = adapter.receive({ from: 'eli', text: 'Unrelated: what time is the standup?', chat: 'other' })
    await until(() => adapter.sent.some(m => m.text.startsWith('Got it. The agent is restarting')), 15_000)
    expect(Date.now() - before).toBeLessThan(10_000)
    expect(read<{ n: number }>("SELECT COUNT(*) AS n FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE e.platform_message_id = ?", `m-${question}`)[0]!.n).toBe(1)

    const restarted = new (relay.constructor as typeof import('../src/relay.ts').Relay)({ kernel: client, hands, broker: (relay as unknown as { deps: { broker: never } }).deps.broker, dbPath: paths.dbPath, maxLegs: 2, tickMs: 50, pollMs: 100, endpoints: await client.call('hands.endpoints', {}) })
    await restarted.start()
    cleanups.push(() => restarted.stop())
    await until(() => stage(ticketId) === 'ready', 90_000)

    const reports = read<{ status: string }>('SELECT status FROM leg_reports WHERE ticket_id = ? ORDER BY rowid', ticketId).map(r => r.status)
    expect(reports[2]).toBe('interrupted')
    expect(reports.filter(s => s === 'crashed' || s === 'stalled')).toEqual([])
    const did = (await client.call('campaign.view', { ticketId })).progressTail.filter(p => p.startsWith('did '))
    expect(did).toEqual(['did t1', 'did t2', 'did t3', 'did t4', 'did t5', 'did t6'])
    expect(read('SELECT COUNT(*) AS n FROM baton_tasks WHERE ticket_id = ? AND passes = 1', ticketId)).toEqual([{ n: 6 }])
    expect(kernel.gateway.tickets.unseen(ticketId)).toEqual([])
  }, 150_000)

  it('a campaign whose legs leave the work folder as they found it parks after idleLegs, with one alert', async () => {
    const { client, kernel, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, idleLegs: 2 } }, author: 'test', reason: 'park early' })
    const { ticketId } = await request('Grind forever [noplan]', { class: 'campaign' })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'parked', 90_000)
    expect(kernel.gateway.tickets.view(ticketId).reason).toBe('no-progress')
    const marks = read<{ work_mark: string | null }>('SELECT work_mark FROM legs WHERE ticket_id = ? ORDER BY number', ticketId).map(l => l.work_mark)
    expect(marks).toHaveLength(3)
    expect(new Set(marks).size).toBe(1)
    expect(marks[0]).toMatch(/^[0-9a-f]{32}$/)
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'alert'").map(a => a.text)).toEqual([expect.stringMatching(/its last 2 legs left the work folder exactly as they found it/)])
  }, 120_000)

  it('a budget of 1 weekly-% stops it within one model step with exactly one alert', async () => {
    const { client, kernel, relay, request, read, stage } = await boot()
    const { policy } = await client.call('policy.current', {})
    // This grind changes no files; only the budget should stop it here.
    await client.call('policy.propose', { policy: { ...policy, tickets: { ...policy.tickets, idleLegs: 50 } }, author: 'test', reason: 'budget only' })
    const { ticketId } = await request('Grind forever [noplan]', { class: 'campaign', budgetPct: 1 })
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'parked', 90_000)
    expect(kernel.gateway.tickets.view(ticketId).reason).toBe('budget-pct')
    const spent = kernel.budget.ticketSpent(ticketId)
    // Admission refuses the step that would pass the cap, so the spend ends within one step of it.
    const step = spent.pct / spent.requests
    expect(Math.abs(spent.pct - 1)).toBeLessThan(step * 1.5)
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'alert'").map(a => a.text)).toEqual([expect.stringMatching(/reached its budget of 1 weekly-%/)])
  }, 120_000)
})


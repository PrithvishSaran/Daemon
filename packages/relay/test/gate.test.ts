import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { boot, cleanups, until } from './harness.ts'

/** The human gate end to end on the stand-in: standing order, reviewer, person; park and take ready work. */
describe('human gate', () => {
  it('os-reviewer approves a fetch the Mandate already allows: no question, the next leg reads the approval', async () => {
    const { kernel, relay, request, read, stage } = await boot()
    const { ticketId } = await request('Fetch the package [approve:fetch]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'ready', 30_000)
    expect(kernel.gateway.tickets.view(ticketId).legs).toBe(2)
    expect(read("SELECT actor FROM ledger WHERE kind = 'gate.approved'")).toEqual([{ actor: 'reviewer' }])
    expect(read("SELECT 1 FROM outbox_items WHERE purpose = 'question'")).toEqual([])
    expect(read<{ text: string }>("SELECT text FROM outbox_items WHERE purpose = 'result'")[0]!.text).toContain('Approved (reviewer): fetch https://registry.npmjs.org/left-pad.')
  }, 60_000)

  it('anything else asks the person: waiting-person, other work runs meanwhile, Allow resumes it with a new leg', async () => {
    const { kernel, adapter, relay, request, read, stage } = await boot()
    const { ticketId } = await request('Comment on the PR [approve:github-comment]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'waiting-person', 30_000)
    await until(() => adapter.sent.some(m => m.text.includes('asks to github-comment PR 12')))
    const question = adapter.sent.find(m => m.text.includes('asks to github-comment PR 12'))!
    expect(question.text).toBe('"Comment on the PR [approve:github-comment]" asks to github-comment PR 12. Allow it?')
    expect(question.buttons.map(b => b.label)).toEqual(['Allow', 'Don\'t'])
    expect(read('SELECT kind, ticket_id FROM questions')).toEqual([{ kind: 'approval', ticket_id: ticketId }])

    // Park and take ready work: another request runs to the end while this one waits.
    const other = await request('Rename the notes file')
    await until(() => stage(other.ticketId) === 'ready', 30_000)
    expect(stage(ticketId)).toBe('waiting-person')

    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: question.buttons[0]!.id } })
    await until(() => stage(ticketId) === 'ready', 30_000)
    expect(kernel.gateway.tickets.view(ticketId).legs).toBe(2)
    expect(read<{ text: string }>('SELECT text FROM outbox_items WHERE purpose = \'result\' AND ticket_id = ?', ticketId)[0]!.text).toContain('Approved by the person')
  }, 90_000)

  it('a plain question takes a free-text answer on the thread, which reaches the next leg', async () => {
    const { adapter, relay, request, read, stage } = await boot()
    const { ticketId } = await request('Draft the notes [askonce]')
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => stage(ticketId) === 'waiting-person', 30_000)
    await until(() => adapter.sent.some(m => m.text === 'Which branch, main or release-2?'))
    expect(adapter.sent.find(m => m.text === 'Which branch, main or release-2?')!.buttons.map(b => b.label)).toEqual(['Use your judgement'])
    adapter.receive({ from: 'eli', text: 'main please' })
    await until(() => stage(ticketId) === 'ready', 30_000)
    expect(read<{ text: string }>('SELECT text FROM outbox_items WHERE purpose = \'result\' AND ticket_id = ?', ticketId)[0]!.text).toContain('Answer from the person: main please')
  }, 60_000)

  it('a routine whose standing order pre-authorises the action proceeds without asking anyone', async () => {
    const { relay, request, read, stage, paths } = await boot()
    await request('Say hello so the owner has a chat')
    const dir = join(paths.osHome, 'routines')
    mkdirSync(dir, { recursive: true })
    // The kernel syncs routine files every 5 s; an occurrence must still be ahead when it compiles.
    const at = new Date(Date.now() + 7000).toISOString()
    writeFileSync(join(dir, 'pr-comment.md'), `---\nid: pr-comment\ntitle: "Comment on PR [approve:github-comment]"\ntiming: { kind: at, at: "${at}" }\nscope: Leave the agreed review comment on PR 12.\napprove: [github-comment]\n---\nComment.\n`)
    await relay.start()
    cleanups.push(() => relay.stop())
    await until(() => read("SELECT 1 FROM tickets WHERE requester_kind = 'routine'").length === 1, 30_000)
    const ticketId = read<{ ticket_id: string }>("SELECT ticket_id FROM tickets WHERE requester_kind = 'routine'")[0]!.ticket_id
    await until(() => stage(ticketId) === 'ready', 30_000)
    expect(read("SELECT actor FROM ledger WHERE kind = 'gate.approved'")).toEqual([{ actor: 'standing-order' }])
    expect(read("SELECT 1 FROM questions")).toEqual([])
  }, 60_000)
})

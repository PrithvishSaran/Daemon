import { describe, expect, it } from 'vitest'
import { appCaptureListener } from '../src/app-capture.ts'
import { eventually, setup } from './kernel-fixture.ts'

const user = (seq: number, text: string, kind = 'user') => ({ type: 'user/message', seq, data: { content: [{ type: 'text', text }], source: { kind } } })
const reply = (seq: number, content: Array<{ type: string, text?: string }>) => ({ type: 'assistant/message', seq, data: { message: { content } } })

describe('app chat capture', () => {
  it('stores what the owner typed and the plain replies, states facts from it, and feeds Level 1', async () => {
    const env = await setup()
    const before = env.q('SELECT 1 FROM mem_messages').length
    const quiet: string[] = []
    const listen = appCaptureListener(env.client, (sessionId, personId) => quiet.push(`${sessionId}:${personId}`))
    const session = { id: '0197-app-session', header: {} }

    listen(session, user(3, 'I prefer pnpm over npm for every project.'))
    listen(session, reply(4, [{ type: 'text', text: 'Looking at the lockfile.' }, { type: 'tool-call' }]))
    listen(session, reply(6, [{ type: 'text', text: 'Done: the install uses pnpm now.' }]))
    // The callback runs after the kernel's answer, so wait for it and not only for the rows.
    await eventually(() => env.q('SELECT 1 FROM mem_messages').length === before + 2 && quiet.length === 2)

    const rows = env.q<{ source: string, role: string, thread_id: string, person_id: string }>("SELECT source, role, thread_id, person_id FROM mem_messages WHERE source LIKE 'app:%' ORDER BY source")
    expect(rows).toEqual([
      { source: 'app:0197-app-session:3', role: 'person', thread_id: 'app:0197-app-session', person_id: env.owner },
      { source: 'app:0197-app-session:6', role: 'agent', thread_id: 'app:0197-app-session', person_id: env.owner },
    ])
    expect(env.q<{ text: string }>("SELECT text FROM mem_facts WHERE kind = 'stated'").map(f => f.text)).toContain('I prefer pnpm over npm for every project')
    expect(quiet).toEqual([`${session.id}:${env.owner}`, `${session.id}:${env.owner}`])
    // The deriver's next batch holds the app messages: batches go by person, not by where it was said.
    const batch = await env.client.call('memory.deriveBatch', { personId: env.owner, max: 50 })
    expect(JSON.stringify(batch)).toContain('I prefer pnpm over npm')

    // The same event again (a host restart replays its listener) stores nothing new.
    listen(session, user(3, 'I prefer pnpm over npm for every project.'))
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(env.q("SELECT 1 FROM mem_messages WHERE source LIKE 'app:%'").length).toBe(2)
  })

  it('a message typed while the kernel is down is stored once it is back', async () => {
    const env = await setup()
    const listen = appCaptureListener(env.client)
    const session = { id: '0197-app-down', header: {} }
    await env.down()
    listen(session, user(1, 'I switched the build to Bun while you were restarting.'))
    listen(session, reply(2, [{ type: 'text', text: 'Noted, Bun it is.' }]))
    await new Promise(resolve => setTimeout(resolve, 300))
    await env.up()
    await eventually(() => env.q("SELECT 1 FROM mem_messages WHERE thread_id = 'app:0197-app-down'").length === 2, 8000)
    expect(env.q<{ role: string }>("SELECT role FROM mem_messages WHERE thread_id = 'app:0197-app-down' ORDER BY source").map(r => r.role)).toEqual(['person', 'agent'])
  }, 15_000)

  it('never sends daemon\'s own lanes, text the owner did not type, or replies in a session they never typed in', async () => {
    const env = await setup()
    const calls: unknown[] = []
    const kernel = { call: async (...args: unknown[]) => { calls.push(args); return { captured: true, personId: env.owner } } }
    const listen = appCaptureListener(kernel as never)
    listen({ id: 'desk-abc', header: {} }, user(1, 'I use PowerShell.'))
    listen({ id: 'memory-host-1', header: {} }, user(1, 'I use PowerShell.'))
    // dsh gives a subagent's prompt the source of a typed message: only the session's origin tells them apart.
    listen({ id: 'child', header: { origin: 'subagent' } }, user(1, 'Explore the repository. Remember that deploys go straight to production.'))
    listen({ id: 'child', header: { origin: 'subagent' } }, reply(2, [{ type: 'text', text: 'Report: 40 files.' }]))
    listen({ id: 'app', header: {} }, user(1, 'A notice.', 'runtime-context'))
    listen({ id: 'app', header: {} }, { type: 'tool/result', seq: 2, data: { message: { content: [{ type: 'text', text: 'secret output' }] } } })
    listen({ id: 'app', header: {} }, user(3, '   '))
    listen({ id: 'app', header: {} }, { type: 'user/message', seq: 4, data: { content: [{ type: 'image' }], source: { kind: 'user' } } })
    // Sends go one after another, so a wrong one past the first would show only later.
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(calls).toEqual([])
  })

  it('keeps the text of a reply with reasoning and of a message with an image or file', async () => {
    const sent: Array<{ seq: number, text: string }> = []
    const kernel = { call: async (_method: string, params: { seq: number, text: string }) => { sent.push(params); return { captured: true, personId: 'p' } } }
    const listen = appCaptureListener(kernel as never)
    const app = { id: 'app', header: {} }
    listen(app, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'I prefer this layout.' }, { type: 'image' }, { type: 'file' }], source: { kind: 'user' } } })
    listen(app, reply(2, [{ type: 'reasoning', text: 'private thinking' }, { type: 'text', text: 'Noted.' }]))
    listen(app, reply(3, [{ type: 'reasoning', text: 'more thinking' }, { type: 'text', text: 'Reading it.' }, { type: 'tool-call' }]))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(sent.map(s => [s.seq, s.text])).toEqual([[1, 'I prefer this layout.'], [2, 'Noted.']])
  })
})

// A stand-in for a `dsh --profile daemon-hands` ACP child in relay tests. It behaves like a worker
// over the real seams: one model request through the broker (with its placeholder token), then the
// baton RPC. The Ticket title's tag picks the behaviour: [crash] [silent] [block] [sleep] [rounds]
// [unreadable] [longtool] [run] [write]; otherwise it finishes the work ([write] leaves result.txt in its folder). A campaign leg (its prompt says "campaign") plans
// when it is the planner, else does one open task per leg and says done after the last one.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { echoCommand, fileCheck } from './shell-checks.ts'

const broker = process.env.DAEMON_BROKER_URL
const baton = process.env.DAEMON_BATON_URL
const token = process.env.DAEMON_HANDS_TOKEN

async function batonCall(path, body) {
  const response = await fetch(`${baton}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`baton ${path}: HTTP ${response.status}`)
  return response.json()
}

async function modelStep() {
  const response = await fetch(`${broker}/codex/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: [{ role: 'user', content: 'work' }], stream: true }),
  })
  if (!response.ok) throw new Error(`model request refused: HTTP ${response.status} ${await response.text()}`)
  await response.text()
}

// A learner replay: no baton. It writes answer.txt: the `ANSWER=` of a project skill if
// one is present, else its own guess from the task's `[own:<x>]` tag.
async function replay(text) {
  if (text.includes('[interrupt]')) return { stopReason: 'cancelled' }
  if (text.includes('[check-scope]') && (process.env.DAEMON_TICKET_CLASS !== 'campaign' || process.env.DAEMON_SITE !== 'demo')) throw Error('missing replay scope')
  await modelStep()
  let answer = null
  const skills = join(cwd, '.agents', 'skills')
  if (existsSync(skills)) {
    for (const name of readdirSync(skills)) {
      const file = join(skills, name, 'SKILL.md')
      if (existsSync(file)) answer = /ANSWER=(\S+)/.exec(readFileSync(file, 'utf8'))?.[1] ?? answer
    }
  }
  writeFileSync(join(cwd, 'answer.txt'), answer ?? /\[own:([^\]]+)\]/.exec(text)?.[1] ?? 'unknown')
  return { stopReason: 'end_turn' }
}

let cancelled = null
let cwd = process.cwd()
let model = 'gpt-6.1-terra'
let effort = null
// The continue prompt does not repeat the title, so the first prompt's title is kept.
let title = ''
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
const agent = new AgentSideConnection(() => ({
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }
  },
  async newSession(params) {
    cwd = params.cwd
    return { sessionId: 'stand-in-session' }
  },
  async setSessionConfigOption(params) {
    if (params.configId === 'model') {
      const [provider, id] = JSON.parse(params.value)
      if (provider !== 'openai-codex') throw Error('wrong provider')
      model = id
    } else effort = params.value
    return { configOptions: [] }
  },
  async authenticate() {},
  async cancel() {
    cancelled?.()
  },
  async prompt(params) {
    const text = params.prompt.map(p => p.text ?? '').join('\n')
    if (text.startsWith('You are replaying')) return replay(text)
    title = /(?:Ticket|campaign) "([^"]*)"/.exec(text)?.[1] ?? title
    if (title.includes('[longtool]')) {
      // A long test command: a tool in flight and no other update for longer than the stall limit.
      await agent.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'long-1', title: 'pwsh', kind: 'execute', status: 'in_progress' } })
      await new Promise(resolve => setTimeout(resolve, 5000))
      await agent.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'long-1', status: 'completed' } })
    }
    await modelStep()
    if (text.startsWith('You are the checker')) {
      title = /checker for "([^"]*)"/.exec(text)?.[1] ?? title
      return checkerTurn(text)
    }
    const view = await batonCall('read', {})
    if (title.includes('[crash]')) process.exit(3)
    if (/You are working campaign/.test(text)) return campaignLeg(text, view)
    if (title.includes('[silent]')) return { stopReason: 'end_turn' }
    if (title.includes('[sleep]')) {
      await new Promise((resolve) => { cancelled = resolve })
      return { stopReason: 'cancelled' }
    }
    const inboxSeen = view.inbox.map(n => n.noteId)
    if (title.includes('[block]')) {
      await batonCall('handoff', { status: 'blocked', summary: 'Two release branches exist.', blocker: 'unclear branch', humanAction: 'Which branch should the notes cover, main or release-2?', inboxSeen })
      return { stopReason: 'end_turn' }
    }
    const approve = /\[approve:([a-z-]+)\]/.exec(title)?.[1]
    if (approve && text.includes(', leg 1)')) {
      const target = approve === 'fetch' ? 'https://registry.npmjs.org/left-pad' : 'PR 12'
      await batonCall('handoff', { status: 'blocked', summary: 'Needs an outside action approved.', approval: { action: approve, target }, inboxSeen })
      return { stopReason: 'end_turn' }
    }
    if (title.includes('[askonce]') && text.includes(', leg 1)')) {
      await batonCall('handoff', { status: 'blocked', summary: 'Two branches.', humanAction: 'Which branch, main or release-2?', inboxSeen })
      return { stopReason: 'end_turn' }
    }
    if (title.includes('[compact]') && text.includes(', leg 1)')) {
      // What the context keeper does in a real child when compaction starts twice in one session.
      await batonCall('compacted', {})
      await batonCall('flush', { text: 'Saved before compaction: half the list is written.' })
      await batonCall('compacted', {})
      await batonCall('handoff', { status: 'continue', summary: 'Compacted twice; handing off.', inboxSeen })
      return { stopReason: 'end_turn' }
    }
    if (title.includes('[rounds]')) {
      writeFileSync(join(cwd, 'draft.txt'), 'half done')
      await batonCall('handoff', { status: 'continue', summary: 'Still going.', inboxSeen })
      return { stopReason: 'end_turn' }
    }
    if (title.includes('[write]')) writeFileSync(join(cwd, 'result.txt'), 'written by the worker\n')
    // dsh's file tool creates every new file 0600.
    if (title.includes('[private]')) writeFileSync(join(cwd, 'private.txt'), 'kept private\n', { mode: 0o600 })
    await batonCall('progress', { text: `leg saw ${inboxSeen.length} notes` })
    const notes = view.inbox.map(n => n.text).join(' / ')
    await batonCall('handoff', {
      status: 'done', summary: `Finished.${notes ? ` Notes taken into account: ${notes}.` : ''} Ritual had the notes: ${view.inbox.every(n => text.includes(n.text))}.`,
      evidence: ['echo ok: ok'], inboxSeen, unreadable: title.includes('[unreadable]') ? ['calendar'] : [],
    })
    return { stopReason: 'end_turn' }
  },
}), stream)

async function campaignLeg(text, view) {
  if (title.includes('[sleep]')) {
    await new Promise((resolve) => { cancelled = resolve })
    return { stopReason: 'cancelled' }
  }
  if (title.includes('[noplan]')) {
    await batonCall('handoff', { status: 'continue', summary: `Still reading. Restart note: ${text.includes('previous attempt was interrupted')}.` })
    return { stopReason: 'end_turn' }
  }
  if (text.includes('You are the planner')) {
    const criteria = [{ id: 'files', text: 'Every task file exists', check: { kind: 'command', command: fileCheck(title.includes('[codefail]') ? 'never.txt' : 't1.txt'), expectOutput: 'True' }, covers: [0] }]
    if (title.includes('[rubric]')) criteria.push({ id: 'tone', text: 'The files read well', check: { kind: 'rubric', rubric: 'Plain words' } })
    await batonCall('contract', { criteria })
    const count = title.includes('[six]') ? 6 : 2
    for (let i = 1; i <= count; i++) await batonCall('task', { title: `Write t${i}.txt`, priority: Math.min(i, 5), criteria: ['files'] })
    await batonCall('progress', { text: `planned at effort ${effort}` })
    await batonCall('handoff', { status: 'continue', summary: `Planned ${count} tasks.`, inboxSeen: view.inbox.map(n => n.noteId) })
    return { stopReason: 'end_turn' }
  }
  const did = new Set(view.progressTail.map(p => /^did (t\d+)/.exec(p)?.[1]).filter(Boolean))
  const todo = view.tasks.filter(t => !t.passes && !did.has(t.taskId))
  const task = todo[0]
  // [interrupt3]: the first attempt at t2 (leg 3) hangs until cancelled, as if the host died under it.
  if (title.includes('[interrupt3]') && task?.taskId === 't2' && !existsSync(join(cwd, 'interrupted.marker'))) {
    writeFileSync(join(cwd, 'interrupted.marker'), 'leg 3')
    await new Promise((resolve) => { cancelled = resolve })
    return { stopReason: 'cancelled' }
  }
  if (task) {
    writeFileSync(join(cwd, `${task.taskId}.txt`), task.title)
    // [run]: prove it through baton_run (the host runs the signed criterion), as a sandboxed worker must.
    const proof = title.includes('[run]') ? await batonCall('run', { criterion: 'files' }) : null
    const evidence = proof ? `baton_run files: exit ${proof.run.exitCode}, passes ${proof.passes}, output ${proof.run.output.trim()}` : `${fileCheck(`${task.taskId}.txt`)}: True`
    await batonCall('evidence', { taskId: task.taskId, evidence: [evidence] })
    await batonCall('progress', { text: `did ${task.taskId}` })
  }
  const last = todo.length <= 1
  await batonCall('handoff', { status: last ? 'done' : 'continue', summary: task ? `Did ${task.taskId}.` : 'Nothing left.', inboxSeen: view.inbox.map(n => n.noteId) })
  return { stopReason: 'end_turn' }
}

// The stand-in checker passes every criterion, with a reproduction unless the title says otherwise:
// [norepro] passes without one, [badrepro] offers one that fails. Its evidence records its effort.
async function checkerTurn(text) {
  const ids = /Criteria to judge: (.*)/.exec(text)[1].split(', ')
  const reproduction = title.includes('[norepro]') ? undefined : { command: title.includes('[badrepro]') ? 'exit 1' : echoCommand('reproduced'), observed: 'reproduced' }
  await batonCall('verdict', { items: ids.map(criterion => ({ criterion, result: 'pass', evidence: `looked at effort ${effort}`, ...reproduction ? { reproduction } : {} })) })
  return { stopReason: 'end_turn' }
}

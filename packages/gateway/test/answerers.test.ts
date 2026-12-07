import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, openReadOnly } from '@daemon/core'
import { type RunningKernel, startKernel } from '@daemon/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { approvalAnswerer, questionAnswerer } from '../src/answerers.ts'
import { HostCommands } from '../src/host-commands.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A real kernel with owner `eli` and trusted `sam`; a claimed Trigger from eli to answer about. */
async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'daemon-gw-'))
  const paths = resolvePaths({ DAEMON_HOME: home })
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  let skew = 0
  const adapter = new FakeAdapter()
  const kernel: RunningKernel = await startKernel({ paths, adapters: [adapter], tickMs: 30, now: () => new Date(Date.now() + skew) })
  cleanups.push(async () => {
    await kernel.stop()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const client = await KernelClient.connectTo(paths)
  cleanups.unshift(() => client.close())

  adapter.receive({ from: 'sam', text: 'hello' })
  await eventually(() => adapter.sent.length === 1)
  const code = /code: (\S{4}-\S{4})/.exec(adapter.sent[0]!.text)![1]!
  adapter.receive({ from: 'eli', text: '', command: { name: 'pair', args: `${code} as Sam` } })
  adapter.receive({ from: 'eli', text: 'please tidy my notes' })
  await eventually(() => adapter.sent.length === 2)
  const { triggers } = await client.call('triggers.claim', { max: 5 })
  const fromRaj = triggers.find(t => t.text === 'please tidy my notes')!
  const triggerOf = (agentId: string) => agentId === 'desk-agent' ? { triggerId: fromRaj.triggerId } : undefined
  const options = { approvalTimeoutSeconds: () => 60, questionTimeoutSeconds: () => 60, pollMs: 20 }
  const press = (from: string, buttonId: string) => adapter.receive({ from, text: '', command: { name: 'button', args: buttonId } })
  return { paths, adapter, client, triggerOf, options, press, skip: (ms: number) => { skew += ms } }
}

const approvalRequest = { agent: { id: 'desk-agent' }, toolName: 'write_file', reason: 'Write notes.md in C:\\notes' }

describe('chat approval answerer', () => {
  it('no answer within the timeout resolves `unavailable` and the tool body does not run', async () => {
    const { adapter, client, triggerOf, options, skip } = await setup()
    const answer = approvalAnswerer(client, triggerOf, options)
    let ran = false
    const tool = async () => {
      const outcome = await answer(approvalRequest, () => Promise.resolve('unavailable'))
      if (outcome === 'allowed-once') ran = true
      return outcome
    }
    const pending = tool()
    await eventually(() => adapter.sent.length === 3)
    expect(adapter.sent[2]!.text).toBe('Allow write_file? Write notes.md in C:\\notes')
    expect(adapter.sent[2]!.buttons.map(b => b.label)).toEqual(['Allow once', 'Deny'])
    skip(61_000)
    expect(await pending).toBe('unavailable')
    expect(ran).toBe(false)
  })

  it('Allow once from the owner allows; a press by anyone else is ignored', async () => {
    const { adapter, client, triggerOf, options, press, paths } = await setup()
    const pending = approvalAnswerer(client, triggerOf, options)(approvalRequest, () => Promise.resolve('unavailable'))
    await eventually(() => adapter.sent.length === 3)
    const [allow] = adapter.sent[2]!.buttons
    press('sam', allow!.id)
    await eventually(() => readLedger(paths).includes('question.refused'))
    press('eli', allow!.id)
    expect(await pending).toBe('allowed-once')
  })

  it('Deny rejects; an aborted request is cancelled; a non-Desk agent is passed on', async () => {
    const { adapter, client, triggerOf, options, press } = await setup()
    const answer = approvalAnswerer(client, triggerOf, options)
    const denied = answer(approvalRequest, () => Promise.resolve('unavailable'))
    await eventually(() => adapter.sent.length === 3)
    press('eli', adapter.sent[2]!.buttons[1]!.id)
    expect(await denied).toBe('rejected')

    const abort = new AbortController()
    const cancelled = answer({ ...approvalRequest, signal: abort.signal }, () => Promise.resolve('unavailable'))
    await eventually(() => adapter.sent.length === 4)
    abort.abort()
    expect(await cancelled).toBe('cancelled')

    expect(await answer({ ...approvalRequest, agent: { id: 'someone-else' } }, () => Promise.resolve('rejected'))).toBe('rejected')
  })
})

describe('chat question answerer', () => {
  it('options become buttons; a plain reply answers as free text; one question at a time', async () => {
    const { adapter, client, triggerOf, options, press } = await setup()
    const pending = questionAnswerer(client, triggerOf, options)({
      agent: { id: 'desk-agent' },
      questions: [
        { id: 'q1', question: 'Which folder?', options: [{ label: 'notes' }, { label: 'archive' }] },
        { id: 'q2', question: 'Anything to keep?' },
      ],
    }, () => Promise.reject(new Error('next')))
    await eventually(() => adapter.sent.length === 3)
    expect(adapter.sent[2]!.buttons.map(b => b.label)).toEqual(['notes', 'archive'])
    press('eli', adapter.sent[2]!.buttons[1]!.id)
    await eventually(() => adapter.sent.length === 4)
    expect(adapter.sent[3]!.text).toBe('Anything to keep?')
    adapter.receive({ from: 'eli', text: 'only the drafts' })
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['archive'] }, { id: 'q2', selected: [], custom: 'only the drafts' }] })
  })

  it('an unanswered question fails the asking tool closed', async () => {
    const { adapter, client, triggerOf, options, skip } = await setup()
    const pending = questionAnswerer(client, triggerOf, options)({ agent: { id: 'desk-agent' }, questions: [{ id: 'q1', question: 'Proceed?' }] }, () => Promise.reject(new Error('next')))
    await eventually(() => adapter.sent.length === 3)
    skip(61_000)
    await expect(pending).rejects.toThrow('nobody answered in time')
  })
})

describe('host commands', () => {
  it('/status reports work, questions, outgoing messages and budget in one message', async () => {
    const { adapter, client, paths } = await setup()
    adapter.receive({ from: 'eli', text: '', command: { name: 'status', args: '' } })
    await eventually(() => adapter.sent.length === 2)
    const { triggers } = await client.call('triggers.claim', { max: 5 })
    const status = triggers.find(t => t.command?.name === 'status')!
    expect(await new HostCommands(client, paths).handle(status)).toBe(true)
    await eventually(() => adapter.sent.length === 3)
    expect(adapter.sent[2]!.text).toBe(['Running.', 'Tickets: none running.', 'Waiting for an answer: nothing.', 'Messages waiting to go out: 0.', 'Budget today: 0.00 weekly-% spent; no cap set.'].join('\n'))
  })
})

function readLedger(paths: ReturnType<typeof resolvePaths>): string[] {
  const db = openReadOnly(paths.dbPath)
  try {
    return db.prepare('SELECT kind FROM ledger').all().map(r => String(r.kind))
  } finally {
    db.close()
  }
}

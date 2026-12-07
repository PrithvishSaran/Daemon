import { describe, expect, it, vi } from 'vitest'
import { apply, guardNote } from '../src/plugin.ts'
import { StepWatch, describe as say } from '../src/watch.ts'

const MIN = 60_000

describe('StepWatch', () => {
  it('lets a normal long reply through: varied text, under the size and time limits', () => {
    const w = new StepWatch()
    w.start('a', 0)
    let verdict = null
    // 2,000 CSV rows, all different: 100k characters over 5 minutes.
    for (let i = 0; i < 2000 && verdict === null; i++) verdict = w.add('a', `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')},NVDA,${(100 + i * 0.37).toFixed(2)},${1_000_000 + i * 7919}\n`.padEnd(50, ' '), i * 150)
    expect(verdict).toBeNull()
    expect(w.tick(5 * MIN)).toEqual([])
  })

  it('stops a reply that streams past the time limit, also when it goes silent', () => {
    const w = new StepWatch({ maxMinutes: 10, maxChars: 150_000, repeats: 8 })
    w.start('a', 0)
    expect(w.add('a', 'x'.repeat(10), 9 * MIN)).toBeNull()
    expect(w.add('a', 'y', 10 * MIN + 1)).toMatchObject({ kind: 'time', chars: 11 })
    w.start('b', 0)
    expect(w.tick(11 * MIN)).toEqual([{ attempt: 'b', verdict: expect.objectContaining({ kind: 'time' }) }])
    expect(w.tick(12 * MIN)).toEqual([])
  })

  it('stops a reply that grows past the size limit', () => {
    const w = new StepWatch({ maxMinutes: 10, maxChars: 1000, repeats: 8 })
    w.start('a', 0)
    expect(w.add('a', 'z'.repeat(600), 1000)).toBeNull()
    expect(w.add('a', 'q'.repeat(600), 2000)).toMatchObject({ kind: 'size', chars: 1200 })
  })

  it('stops a reply that loops on the same block of text', () => {
    const w = new StepWatch()
    w.start('a', 0)
    let verdict = null
    const line = 'const rows = data.map(r => ({ date: r.date, close: r.close, volume: r.volume })); // same again\n'
    for (let i = 0; i < 200 && verdict === null; i++) verdict = w.add('a', line, i * 100)
    expect(verdict).toMatchObject({ kind: 'loop' })
    expect(say(verdict!)).toMatch(/repeating the same text/)
  })

  it('forgets a reply once it ends', () => {
    const w = new StepWatch()
    w.start('a', 0)
    w.end('a')
    expect(w.tick(60 * MIN)).toEqual([])
  })
})

describe('the guard plugin', () => {
  function host() {
    const listeners = new Map<string, (...args: never[]) => unknown>()
    let clock: (() => void) | undefined
    const ctx = {
      on: (event: string, l: (...args: never[]) => unknown) => { listeners.set(event, l); return () => {} },
      effect: (body: () => () => void) => { body() },
    }
    const stream = (payload: { agent: unknown, frame: unknown }) => (listeners.get('agent/assistant-stream') as (p: typeof payload) => void)(payload)
    const preExecute = (exec: unknown) => (listeners.get('tools/pre-execute') as (e: unknown, next: () => Promise<unknown>) => Promise<unknown>)(exec, async () => ({ kind: 'allow' }))
    return { ctx, emit: (agent: unknown, frame: unknown) => stream({ agent, frame }), preExecute, clock: () => clock?.() }
  }
  function agent() {
    return { cancel: vi.fn(), followup: vi.fn(), whenIdle: vi.fn(async () => {}) }
  }

  it('cancels a runaway reply with a recorded reason and tells the agent to continue in smaller steps', async () => {
    const h = host()
    apply(h.ctx, { maxChars: 2000 })
    const a = agent()
    h.emit(a, { type: 'start', attemptId: 'x' })
    for (let i = 0; i < 30; i++) h.emit(a, { type: 'chunk', attemptId: 'x', chunk: { type: 'tool-call-delta', argumentsDelta: `${i}`.padEnd(100, '.') } })
    expect(a.cancel).toHaveBeenCalledTimes(1)
    expect(a.cancel.mock.calls[0]![0]).toEqual({ kind: 'hook', reason: expect.stringMatching(/^daemon step guard: the reply grew past/) })
    expect(a.cancel.mock.calls[0]![1]).toEqual({ keepInbox: true })
    await Promise.resolve(); await Promise.resolve()
    const note = a.followup.mock.calls[0]![0] as { role: string, content: Array<{ text: string }>, source: { kind: string } }
    expect(note.role).toBe('user')
    expect(note.source.kind).toBe('daemon-step-guard')
    expect(note.content[0]!.text).toMatch(/write a short script that produces the data or file, run it/)
  })

  it('ignores reasoning and stops nagging after two follow-ups in an hour', async () => {
    const h = host()
    apply(h.ctx, { maxChars: 500, followups: 2 })
    const a = agent()
    h.emit(a, { type: 'start', attemptId: 'r' })
    h.emit(a, { type: 'chunk', attemptId: 'r', chunk: { type: 'reasoning-delta', text: 'think '.repeat(500) } })
    expect(a.cancel).not.toHaveBeenCalled()
    for (const id of ['1', '2', '3']) {
      h.emit(a, { type: 'start', attemptId: id })
      h.emit(a, { type: 'chunk', attemptId: id, chunk: { type: 'text-delta', text: 'w'.repeat(600) } })
      h.emit(a, { type: 'end', attemptId: id })
    }
    await Promise.resolve(); await Promise.resolve()
    expect(a.cancel).toHaveBeenCalledTimes(3)
    const texts = a.followup.mock.calls.map(c => (c[0] as { content: Array<{ text: string }> }).content[0]!.text)
    expect(texts.map(t => t.includes('the work is paused'))).toEqual([false, false, true])
  })

  it('refuses a workflow started by an agent that is itself delegated, at any depth', async () => {
    const h = host()
    apply(h.ctx)
    const at = (depth: number | undefined, options: { subagentDepth?: number } = {}) => ({ session: { header: depth === undefined ? {} : { delegationDepth: depth } }, options })
    expect(await h.preExecute({ name: 'workflow', agent: at(undefined) })).toEqual({ kind: 'allow' })
    expect(await h.preExecute({ name: 'workflow', agent: at(0) })).toEqual({ kind: 'allow' })
    expect(await h.preExecute({ name: 'workflow', agent: at(1) })).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/already part of a workflow or a subagent/) })
    expect(await h.preExecute({ name: 'workflow', agent: at(0, { subagentDepth: 2 }) })).toMatchObject({ kind: 'deny' })
    expect(await h.preExecute({ name: 'bash', agent: at(3) })).toEqual({ kind: 'allow' })
    expect(await h.preExecute({ name: 'workflow' })).toEqual({ kind: 'allow' })
  })

  it('words its notes plainly', () => {
    expect(guardNote({ kind: 'time', minutes: 18.4, chars: 1_400_000 }, false)).toMatch(/^daemon's step guard stopped your last reply: one reply had been generating for 18 min without finishing \(1400k characters so far\)\. Do not write large content inline/)
  })
})

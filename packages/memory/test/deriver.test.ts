import { CONCLUSION_BATCH_JSON_SCHEMA, type MemoryPolicy } from '@daemon/contract'
import { withReadOnly } from '@daemon/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Deriver, type MemoryRun, type MemoryRunRequest } from '../src/deriver.ts'
import { recall } from '../src/recall.ts'
import { eventually, setup } from './kernel-fixture.ts'

const derivers: Deriver[] = []
afterEach(async () => {
  for (const d of derivers.splice(0)) await d.stop()
})

function level1(over: Partial<MemoryPolicy['level1']> = {}): MemoryPolicy['level1'] {
  return { enabled: true, effort: { derive: 'low', ask: 'low', dream: 'medium' }, idleSeconds: 120, minMessages: 10, nightlyAt: '03:30', maxBadBatches: 3, ...over }
}

/** A runner that answers with `answer(request)` and remembers every request. */
function fakeRunner(answer: (request: MemoryRunRequest) => MemoryRun | Promise<MemoryRun>) {
  const requests: MemoryRunRequest[] = []
  return { requests, runner: { run: async (request: MemoryRunRequest) => { requests.push(request); return answer(request) }, model: () => 'gpt-6.1-terra' } }
}

async function deriverWith(answer: (request: MemoryRunRequest) => MemoryRun | Promise<MemoryRun>, policy = level1(), dreamedSince?: (personId: string, at: Date) => boolean) {
  const env = await setup()
  const fake = fakeRunner(answer)
  const deriver = new Deriver({ kernel: env.client, runner: fake.runner, policy: () => policy, ...dreamedSince ? { dreamedSince } : {} })
  derivers.push(deriver)
  return { ...env, ...fake, deriver }
}

/** A conclusion quoting the owner's first message, with ids read from the prompt the runner got. */
function quoteFirst(request: MemoryRunRequest): MemoryRun {
  const data = JSON.parse(request.prompt.slice(request.prompt.indexOf('{'))) as { PERSON: string, DATA: Array<{ id: string, speaker: string, text: string }> }
  const first = data.DATA.find(m => m.speaker === 'person')!
  return {
    stopReason: 'completed',
    structured: {
      conclusions: [{ about: data.PERSON, kind: 'explicit', text: 'Writes scripts in PowerShell.', keywords: ['pwsh'], evidence: [{ messageId: first.id, quote: 'PowerShell' }], premises: [], confidence: 'high' }],
      supersedes: [], episodeSummary: 'Shells and the Friday release.',
    },
  }
}

/** A dream that rewrites the card into one learned line on the first fact. */
function dreamCard(request: MemoryRunRequest): MemoryRun {
  const data = JSON.parse(request.prompt.slice(request.prompt.indexOf('{'))) as { FACTS: Array<{ id: string }> }
  return { stopReason: 'completed', structured: { supersedes: [], inductive: [], card: [{ text: 'Scripts in PowerShell.', factIds: [data.FACTS[0]!.id] }] } }
}

describe('memory Level 1 deriver in the host', () => {
  it('reuses the idle timer through a burst and retires a disposed Desk', async () => {
    const { client, owner } = await setup()
    const policy = vi.fn(() => level1({ idleSeconds: 1 }))
    const deriver = new Deriver({ kernel: client, runner: fakeRunner(quoteFirst).runner, policy })
    vi.useFakeTimers()
    try {
      deriver.watch('gone', owner, () => undefined, () => false)
      for (let i = 0; i < 100; i++) deriver.activity('gone')
      expect(policy).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(4000)
      deriver.activity('gone')
      expect(policy).toHaveBeenCalledTimes(1)
    } finally {
      await deriver.stop()
      vi.useRealTimers()
    }
  })

  it('`/new` runs the memory preset on the pending messages and the kernel stores what passes', async () => {
    const { deriver, requests, q, owner } = await deriverWith(quoteFirst)
    await deriver.newSession(owner)
    expect(requests).toHaveLength(1)
    const [request] = requests
    expect(request).toMatchObject({ parent: null, preset: 'daemon-memory', effort: 'low', outputSchema: CONCLUSION_BATCH_JSON_SCHEMA })
    expect(request!.childId).toMatch(/^memory-[0-9a-f-]{36}$/)
    expect(request!.prompt).toContain(`"PERSON": "${owner}"`)
    expect(request!.prompt).toContain('I moved from bash to PowerShell')
    expect(q('SELECT kind, text, origin FROM mem_facts')).toEqual([{ kind: 'explicit', text: 'Writes scripts in PowerShell.', origin: 'deriver' }])
    expect(q('SELECT source FROM mem_episodes')).toEqual([{ source: 'deriver' }])
    // Nothing is pending now, so a second /new runs no subagent.
    await deriver.newSession(owner)
    expect(requests).toHaveLength(1)
  })

  it('does nothing while Level 1 is off, and an idle Desk waits for `minMessages`', async () => {
    const off = await deriverWith(quoteFirst, level1({ enabled: false }))
    await off.deriver.newSession(off.owner)
    expect(off.requests).toEqual([])

    const { deriver, requests, owner } = await deriverWith(quoteFirst, level1({ idleSeconds: 1, minMessages: 3 }))
    const parent = { desk: true }
    let idle = false
    deriver.watch('desk-1', owner, () => parent, () => idle)
    await new Promise(resolve => setTimeout(resolve, 1300))
    expect(requests).toEqual([]) // the Desk was busy: the idle clock restarted
    idle = true
    await eventually(() => requests.length === 1, 3000)
    expect(requests[0]!.parent).toBe(parent)
  })

  it('an idle Desk with fewer than `minMessages` new messages runs nothing', async () => {
    const { deriver, requests, owner } = await deriverWith(quoteFirst, level1({ idleSeconds: 1, minMessages: 10 }))
    deriver.watch('desk-1', owner, () => ({}), () => true)
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(requests).toEqual([])
  })

  it('a failed or unfinished subagent falls back to Level 0: recorded, nothing stored, the cursor stays', async () => {
    let call = 0
    const { deriver, requests, q, owner } = await deriverWith(() => {
      call++
      if (call === 1) throw new Error('rate limited')
      return { stopReason: 'error', diagnostic: 'no structured result' }
    })
    await deriver.newSession(owner)
    await deriver.newSession(owner)
    expect(requests).toHaveLength(2)
    expect(q('SELECT kind, outcome, reason FROM memory_runs ORDER BY rowid')).toEqual([
      { kind: 'derive', outcome: 'fallback', reason: 'subagent failed: rate limited' },
      { kind: 'derive', outcome: 'fallback', reason: 'subagent ended error: no structured result' },
    ])
    expect(q('SELECT 1 FROM mem_facts')).toEqual([])
    expect(q("SELECT 1 FROM capture_cursors WHERE session_id LIKE 'deriver:%'")).toEqual([])
  })

  it('with Level 1 on and its budget used up, no subagent runs, Level 0 recall still answers, and /memory reports the fallback', async () => {
    const { deriver, requests, owner, client, adapter, q, paths } = await deriverWith(quoteFirst)
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, caps: { ...policy.caps, memoryDailyPct: 0.001 }, memory: { ...policy.memory, level1: { ...policy.memory.level1, enabled: true } } }, author: 'test', reason: 'memory budget' })
    await deriver.newSession(owner)
    expect(requests).toEqual([])
    expect(q<{ reason: string }>("SELECT reason FROM memory_runs WHERE outcome = 'fallback'")[0]!.reason).toMatch(/^budget: memory spend today .* would pass its daily budget of 0\.001$/)
    expect(q('SELECT 1 FROM mem_facts')).toEqual([])

    const before = adapter.sent.length
    adapter.receive({ from: 'eli', text: '', command: { name: 'memory', args: '' } })
    await eventually(() => adapter.sent.length === before + 1)
    expect(adapter.sent[before]!.text).toMatch(/^Memory: Level 1 \(your selected model\)\. .*\nNot yet read by Level 1: 3 message\(s\)\. .* Last run fell back to Level 0 \(.*Z\): budget: memory spend today/)
    // Level 0 recall needs no budget.
    const found = withReadOnly(paths.dbPath, db => recall(db, { personIds: [owner], query: 'PowerShell', now: new Date(), maxChars: 4800 }))
    expect(found.items.length).toBeGreaterThan(0)
  })

  it('the panel lists a paused Level 1 under health', async () => {
    const { client, owner } = await deriverWith(quoteFirst)
    const { policy } = await client.call('policy.current', {})
    await client.call('policy.propose', { policy: { ...policy, memory: { ...policy.memory, level1: { ...policy.memory.level1, enabled: true, maxBadBatches: 1 } } }, author: 'test', reason: 'pause fast' })
    const batch = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    const bad = { about: owner, kind: 'explicit' as const, text: 'Invented.', keywords: [], evidence: [{ messageId: batch.messages[0]!.id, quote: 'not said' }], premises: [], confidence: 'high' as const }
    await client.call('memory.applyDerived', { personId: owner, upTo: batch.upTo, batch: { conclusions: [bad], supersedes: [], episodeSummary: '' } })
    expect((await client.call('panel.state', {})).health.filter(h => h.kind === 'memory')).toHaveLength(1)
  })

  it('the nightly sweep runs once, at `nightlyAt` and not before: derive, then the dream writes the card', async () => {
    const { deriver, requests, owner, q } = await deriverWith(request => request.prompt.startsWith('Consolidate') ? dreamCard(request) : quoteFirst(request), level1({ nightlyAt: '03:30' }))
    deriver.tick(new Date(2026, 10, 9, 3, 29), owner)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(requests).toEqual([])
    deriver.tick(new Date(2026, 10, 9, 3, 31), owner)
    await eventually(() => q("SELECT 1 FROM memory_runs WHERE kind = 'dream'").length === 1)
    deriver.tick(new Date(2026, 10, 9, 3, 45), owner)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(requests.map(r => [r.parent, r.effort, r.prompt.slice(0, 11)])).toEqual([[null, 'low', 'Read the co'], [null, 'medium', 'Consolidate']])
    expect(q('SELECT source FROM mem_cards')).toEqual([{ source: 'dream' }])
    expect(q<{ lines: string }>('SELECT lines FROM mem_cards')[0]!.lines).toContain('"kind":"learned","text":"Scripts in PowerShell."')
    expect(q('SELECT 1 FROM mem_card_history')).toEqual([]) // there was no card before this one
  })

  it('a machine that was off at `nightlyAt` catches up once it is on; a host restarted after the dream does not', async () => {
    const off = await deriverWith(request => request.prompt.startsWith('Consolidate') ? dreamCard(request) : quoteFirst(request), level1({ nightlyAt: '03:30' }))
    off.deriver.tick(new Date(2026, 10, 9, 9, 0), off.owner)
    await eventually(() => off.q("SELECT 1 FROM memory_runs WHERE kind = 'dream'").length === 1)
    off.deriver.tick(new Date(2026, 10, 9, 9, 1), off.owner)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(off.requests).toHaveLength(2)

    const asked: string[] = []
    const restarted = await deriverWith(quoteFirst, level1({ nightlyAt: '03:30' }), (_personId, at) => { asked.push(at.toString()); return true })
    restarted.deriver.tick(new Date(2026, 10, 9, 9, 0), restarted.owner)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(restarted.requests).toEqual([])
    expect(asked).toEqual([new Date(2026, 10, 9, 3, 30).toString()])
  })

  it('a night due while a run is in flight waits for it', async () => {
    let finish!: () => void
    const held = new Promise<void>((resolve) => { finish = resolve })
    const { deriver, requests, owner } = await deriverWith(async (request) => { if (requests.length === 1) await held; return request.prompt.startsWith('Consolidate') ? dreamCard(request) : quoteFirst(request) }, level1({ nightlyAt: '03:30' }))
    const running = deriver.derive(owner, null, 'new')
    await eventually(() => requests.length === 1)
    deriver.tick(new Date(2026, 10, 9, 3, 30), owner)
    finish()
    await running
    expect(requests).toHaveLength(1)
    deriver.tick(new Date(2026, 10, 9, 3, 31), owner)
    await eventually(() => requests.length === 2)
    expect(requests[1]!.prompt).toMatch(/^Consolidate/)
  })

  it('a second nightly with no changed fact runs no dream', async () => {
    const { deriver, requests, owner, q } = await deriverWith(request => request.prompt.startsWith('Consolidate') ? dreamCard(request) : quoteFirst(request))
    await deriver.nightly(owner)
    await deriver.nightly(owner)
    expect(requests).toHaveLength(2)
    expect(q("SELECT outcome FROM memory_runs WHERE kind = 'dream'")).toEqual([{ outcome: 'ok' }])
  })
})

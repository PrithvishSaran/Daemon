import { describe, expect, it } from 'vitest'
import { FLUSH_TEXT, RESET_TEXT, compactionObserver } from '../src/keeper.ts'

/** A baton endpoint whose kernel counts compactions and resets at two, plus agents that record injections. */
function rig(kernelUp = true) {
  let count = 0
  const calls: string[] = []
  const fetch = (async (url: string) => {
    calls.push(String(url).split('/').at(-1)!)
    if (!kernelUp) throw new Error('connect ECONNREFUSED')
    count++
    return new Response(JSON.stringify({ count, reset: count >= 2 }), { status: 200 })
  }) as unknown as typeof globalThis.fetch
  const injected: Array<{ session: string, text: string, source: Record<string, unknown> }> = []
  const agents = {
    get: (id: string) => id === 'gone' ? undefined : { inject: (m: { content: Array<{ text: string }>, source: Record<string, unknown> }) => injected.push({ session: id, text: m.content[0]!.text, source: m.source }) },
  }
  const observe = compactionObserver({ url: 'http://kernel/baton', bearer: 'b', fetch }, agents)
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  return { observe, injected, calls, settle }
}

describe('context keeper in the worker child', () => {
  it('asks for a flush on each compaction and, at the reset count, to finish the task and hand off', async () => {
    const { observe, injected, calls, settle } = rig()
    observe({ id: 's1' }, { type: 'assistant/message' })
    observe({ id: 's1' }, { type: 'compaction/start' })
    observe({ id: 's1' }, { type: 'compaction/end', data: { error: 'cancelled' } })
    observe({ id: 'child', header: { origin: 'subagent' } }, { type: 'compaction/end' })
    await settle()
    expect(calls).toEqual([])
    observe({ id: 's1' }, { type: 'compaction/end' })
    await settle()
    observe({ id: 's1' }, { type: 'compaction/end' })
    await settle()
    expect(calls).toEqual(['compacted', 'compacted'])
    expect(injected.map(i => i.text)).toEqual([FLUSH_TEXT, `${FLUSH_TEXT}\n\n${RESET_TEXT}`])
    expect(injected[0]!.source).toMatchObject({ kind: 'relay', form: 'notice' })
  })

  it('still asks for the flush when the kernel is unreachable; a session with no live agent is skipped', async () => {
    const { observe, injected, settle } = rig(false)
    observe({ id: 's1' }, { type: 'compaction/end' })
    observe({ id: 'gone' }, { type: 'compaction/end' })
    await settle()
    expect(injected).toEqual([{ session: 's1', text: FLUSH_TEXT, source: expect.any(Object) }])
  })
})

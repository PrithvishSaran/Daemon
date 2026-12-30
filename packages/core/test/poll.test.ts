import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.useRealTimers())

it('skips overlapping polls, ignores superseded responses and pauses while hidden', async () => {
  vi.useFakeTimers()
  const document = Object.assign(new EventTarget(), { hidden: false })
  const source = readFileSync(new URL('../poll.js', import.meta.url), 'utf8')
  const pagePoll = new Function('document', source + '\nreturn pagePoll')(document)
  const requests: Array<{ signal: AbortSignal, finish: (value: string) => void }> = []
  const read = (signal: AbortSignal) => new Promise<string>(finish => requests.push({ signal, finish }))
  const apply = vi.fn()
  const error = vi.fn()
  const poll = pagePoll(read, apply, error)
  const stop = poll.start(1000)
  await vi.advanceTimersByTimeAsync(3000)
  expect(requests).toHaveLength(1)
  const refreshed = poll.reload()
  expect(requests[0]!.signal.aborted).toBe(true)
  requests[1]!.finish('fresh')
  await refreshed
  requests[0]!.finish('old')
  await vi.advanceTimersByTimeAsync(1000)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  expect(requests[2]!.signal.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(3000)
  expect(requests).toHaveLength(3)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  expect(requests).toHaveLength(4)
  stop()
  expect(requests[3]!.signal.aborted).toBe(true)
  requests[3]!.finish('unmounted')
  await vi.advanceTimersByTimeAsync(2000)
  expect(requests).toHaveLength(4)
  expect(apply.mock.calls).toEqual([['fresh']])
  expect(error).not.toHaveBeenCalled()
})

import type { BrowserContext } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveView } from '../src/view.ts'

function rig() {
  const streams: ReturnType<typeof stream>[] = []
  function stream() {
    let publish: (event: { data: string }) => void = () => {}
    return {
      detach: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
      on: (_: string, send: typeof publish) => { publish = send },
      frame: (data: string) => publish({ data: Buffer.from(data).toString('base64') }),
    }
  }
  const pages = ['first', 'last'].map(name => ({
    viewportSize: () => ({ width: 640, height: 480 }),
    screenshot: async () => Buffer.from(name),
  }))
  const context = { pages: () => pages, on: () => {}, newCDPSession: async () => {
    const cdp = stream()
    streams.push(cdp)
    return cdp
  } }
  const view = new LiveView(context as unknown as BrowserContext)
  const read = (after: number) => view.next(after, new AbortController().signal)
  return { streams, view, read }
}

afterEach(() => { vi.useRealTimers() })

describe('live browser streams', () => {
  it('shares one stream across simultaneous viewers and stays live during a quiet poll', async () => {
    vi.useFakeTimers()
    const { streams, read, view } = rig()
    const frames = await Promise.all([read(0), read(0)])
    expect(streams).toHaveLength(1)
    expect(frames[0]).toBe(frames[1])
    const pending = read(frames[0]!.seq)
    await vi.advanceTimersByTimeAsync(9000)
    expect(streams[0]!.detach).not.toHaveBeenCalled()
    streams[0]!.frame('change')
    expect((await pending)?.data.toString()).toBe('change')
    await vi.advanceTimersByTimeAsync(8001)
    expect(streams[0]!.detach).toHaveBeenCalledOnce()
    view.stop()
  })

  it('switches a waiting viewer promptly and ignores late frames from the old tab', async () => {
    vi.useFakeTimers()
    const { streams, read, view } = rig()
    const first = await read(0)
    const pending = read(first!.seq)
    await vi.advanceTimersByTimeAsync(0)
    view.choose(0)
    expect((await pending)?.data.toString()).toBe('first')
    streams[0]!.frame('old')
    const latest = await read(0)
    expect(latest?.data.toString()).toBe('first')
    const waiting = read(latest!.seq)
    await vi.advanceTimersByTimeAsync(0)
    view.stop()
    expect(await waiting).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })
})

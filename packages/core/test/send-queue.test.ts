import { describe, expect, it } from 'vitest'
import { KernelError } from '../src/kernel-client.ts'
import { SendQueue } from '../src/send-queue.ts'

describe('SendQueue', () => {
  it('retries what the kernel never answered, in order, and drops what it refused', async () => {
    const delivered: string[] = []
    let down = true
    const queue = new SendQueue<string>(async (item) => {
      if (item === 'refused') throw new KernelError('invalid-params', 'no')
      if (down) throw new Error('kernel connection closed')
      delivered.push(item)
    }, { retryMs: 20 })
    for (const item of ['a', 'refused', 'b']) queue.push(item)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(delivered).toEqual([])
    expect(queue.waiting).toBe(3)
    down = false
    await expect.poll(() => delivered).toEqual(['a', 'b'])
    expect(queue.waiting).toBe(0)
  })

  it('keeps at most `limit` records, dropping the oldest', async () => {
    const queue = new SendQueue<number>(async () => { throw new Error('down') }, { limit: 2, retryMs: 1000 })
    for (const n of [1, 2, 3]) queue.push(n)
    expect(queue.waiting).toBe(2)
    queue.stop()
  })
})

import { join, resolve } from 'node:path'
import { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { guardHands } from '../src/guard.ts'

/** A stream end that records what is written to it; `push` feeds it as if the peer sent bytes. */
function end(): { stream: Duplex, written: () => string } {
  const chunks: Buffer[] = []
  const stream = new Duplex({ read() {}, write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback() } })
  return { stream, written: () => Buffer.concat(chunks).toString('utf8') }
}

const settle = () => new Promise(r => setTimeout(r, 20))

describe('the site\'s hands guard', () => {
  it('a frame whose non-ASCII path arrives split across chunks reaches the hands daemon unchanged', async () => {
    const offered = resolve('/tmp/owner-folders/café')
    const brain = end()
    const hands = end()
    guardHands(brain.stream, hands.stream, () => [{ path: offered, access: 'read' }])
    const frame = `${JSON.stringify({ op: 'measure', kind: 'disk', path: join(offered, 'résumé') })}\n`
    const bytes = Buffer.from(frame, 'utf8')
    const cut = bytes.indexOf(Buffer.from('é', 'utf8')) + 1
    brain.stream.push(bytes.subarray(0, cut))
    brain.stream.push(bytes.subarray(cut))
    await settle()
    expect(brain.written()).toBe('')
    expect(hands.written()).toBe(frame)
  })

  it('after attach, raw bytes that follow the frame (even a split character) pass through untouched', async () => {
    const brain = end()
    const hands = end()
    guardHands(brain.stream, hands.stream, () => [])
    const attach = `${JSON.stringify({ op: 'attach', spawnId: 's1' })}\n`
    const tail = Buffer.from('ü', 'utf8')
    brain.stream.push(Buffer.concat([Buffer.from(attach, 'utf8'), tail.subarray(0, 1)]))
    brain.stream.push(tail.subarray(1))
    await settle()
    expect(hands.written()).toBe(`${attach}ü`)
  })
})

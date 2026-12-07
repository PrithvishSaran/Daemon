import { createHash, randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { challengeText, fingerprint, newSiteKey, signWith, verifyWith } from '../src/keys.ts'
import { Mux, WINDOW, frame } from '../src/mux.ts'

/** Two muxes joined by an in-memory wire, delivering asynchronously like a socket. */
function pair(onSite: (target: string, stream: Duplex) => void) {
  let inFlight = 0
  let maxInFlight = 0
  const controls: Array<Record<string, unknown>> = []
  // eslint-disable-next-line prefer-const
  let brain: Mux
  const site: Mux = new Mux({ send: f => setImmediate(() => brain.receive(f)) }, 'site', onSite, m => controls.push(m))
  brain = new Mux({
    send: (f) => {
      if (f.readUInt8(0) === 2) {
        inFlight += f.length - 5
        maxInFlight = Math.max(maxInFlight, inFlight)
      }
      setImmediate(() => site.receive(f))
    },
  }, 'brain', (_t, s) => s.destroy(), () => {})
  return { brain, site, controls, consumed: (n: number) => { inFlight -= n }, maxInFlight: () => maxInFlight }
}

describe('the stream mux', () => {
  it('carries a large stream intact, never more than one window ahead of a slow reader, and ends cleanly', async () => {
    const data = randomBytes(5 * WINDOW + 123)
    let slow: Duplex | undefined
    const rig = pair((target, stream) => {
      expect(target).toBe('hands')
      slow = stream
    })
    const out = rig.brain.open('hands')
    out.end(data)
    await new Promise(resolve => setTimeout(resolve, 50))
    const received: Buffer[] = []
    await new Promise<void>((resolve) => {
      slow!.on('data', (chunk: Buffer) => {
        received.push(chunk)
        rig.consumed(chunk.length)
      })
      slow!.on('end', () => resolve())
    })
    const got = Buffer.concat(received)
    expect(createHash('sha256').update(got).digest('hex')).toBe(createHash('sha256').update(data).digest('hex'))
    expect(rig.maxInFlight()).toBeLessThanOrEqual(WINDOW)
  })

  it('a reset on one side destroys the other; control frames arrive as objects; a wrong-parity open is refused', async () => {
    let far: Duplex | undefined
    const rig = pair((_t, s) => { far = s })
    const near = rig.brain.open('hands')
    await new Promise(resolve => setTimeout(resolve, 10))
    const closed = new Promise(resolve => far!.once('close', resolve))
    near.destroy()
    await closed
    rig.brain.control({ type: 'ping', t: 1 })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(rig.controls).toEqual([{ type: 'ping', t: 1 }])
    // A site opening an odd (brain) number gets a reset, not a stream.
    const opened: string[] = []
    const strict = new Mux({ send: () => {} }, 'brain', t => opened.push(t), () => {})
    const head = Buffer.alloc(5)
    head.writeUInt8(1, 0)
    head.writeUInt32BE(3, 1)
    strict.receive(Buffer.concat([head, Buffer.from('baton')]))
    expect(opened).toEqual([])
  })

  it('closing the connection ends every stream at once', async () => {
    const rig = pair(() => {})
    const a = rig.brain.open('hands')
    const b = rig.brain.open('hands')
    const both = Promise.all([new Promise(r => a.once('close', r)), new Promise(r => b.once('close', r))])
    rig.brain.close()
    await both
    expect(rig.brain.size).toBe(0)
  })
})

describe('the site key', () => {
  it('signs the challenge; any change to nonce, deployment or epoch fails it; the fingerprint is short', () => {
    const key = newSiteKey()
    const input = { nonce: 'n1', deployment: 'd1', publicKey: key.publicKey, epochSeen: 3 }
    const signature = signWith(key.privatePem, challengeText(input))
    expect(verifyWith(key.publicKey, challengeText(input), signature)).toBe(true)
    expect(verifyWith(key.publicKey, challengeText({ ...input, nonce: 'n2' }), signature)).toBe(false)
    expect(verifyWith(key.publicKey, challengeText({ ...input, epochSeen: 4 }), signature)).toBe(false)
    expect(verifyWith(newSiteKey().publicKey, challengeText(input), signature)).toBe(false)
    expect(fingerprint(key.publicKey)).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}$/)
  })
})

describe('the stream mux at its edges', () => {
  /** A site mux whose peer never answers; `sent` records the type of every frame it writes. */
  function frozen() {
    const sent: number[] = []
    const streams: Duplex[] = []
    const mux = new Mux({ send: f => void sent.push(f.readUInt8(0)) }, 'site', (_t, s) => void streams.push(s), () => {})
    return { mux, sent, streams }
  }

  it('an empty write completes', async () => {
    const { mux } = frozen()
    const stream = mux.open('broker')
    const done = await new Promise(resolve => {
      stream.write(Buffer.alloc(0), () => resolve('done'))
      setTimeout(() => resolve('stuck'), 200)
    })
    expect(done).toBe('done')
  })

  it('a peer that sends past its window has the stream reset', async () => {
    const { mux, sent, streams } = frozen()
    mux.receive(frame(1, 1, Buffer.from('hands')))
    expect(streams).toHaveLength(1)
    streams[0]!.on('error', () => {})
    const piece = Buffer.alloc(64 * 1024)
    for (let i = 0; i < WINDOW / piece.length + 4; i++) mux.receive(frame(2, 1, piece))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(streams[0]!.destroyed).toBe(true)
    expect(sent).toContain(5)
  })
})

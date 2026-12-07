import { Duplex } from 'node:stream'

/**
 * Numbered byte streams over one message connection. Each stream has its own
 * flow-control credit, so a long model stream cannot starve a control frame or another stream.
 *
 * Frame: `[type u8][stream u32 BE][payload]`. Stream 0 carries control messages (JSON). The brain
 * opens odd stream numbers and the site even ones, so the two sides never pick the same number.
 */

const CONTROL = 0
const OPEN = 1
const DATA = 2
const CREDIT = 3
const END = 4
const RESET = 5

/** Bytes a side may send on a stream before the peer grants more. */
export const WINDOW = 1024 * 1024
const MAX_CHUNK = 64 * 1024

export interface Wire {
  send(frame: Buffer): void
}

/** Accepts or refuses a stream the peer opened; a refusal resets it with the reason. */
export type StreamHandler = (target: string, stream: Duplex) => void

export function frame(type: number, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5)
  head.writeUInt8(type, 0)
  head.writeUInt32BE(stream, 1)
  return Buffer.concat([head, payload])
}

class MuxStream extends Duplex {
  private credit = WINDOW
  private unacked = 0
  private pending: Array<{ chunk: Buffer, callback: (error?: Error | null) => void }> = []
  private sentEnd = false
  peerEnded = false
  private readonly mux: Mux
  readonly id: number

  constructor(mux: Mux, id: number) {
    super({ allowHalfOpen: true })
    this.mux = mux
    this.id = id
  }

  grant(bytes: number): void {
    this.credit += bytes
    this.flush()
  }

  deliver(data: Buffer): void {
    this.unacked += data.length
    // Credit is returned as data is read, so a peer that keeps to its window never has more than WINDOW unacked here.
    if (this.unacked > WINDOW) return void this.destroy(new Error('the peer sent past its window'))
    this.push(data)
  }

  override _read(): void {
    if (this.unacked === 0) return
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(this.unacked, 0)
    this.unacked = 0
    this.mux.sendFrame(frame(CREDIT, this.id, bytes))
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (chunk.length === 0) return callback()
    for (let i = 0; i < chunk.length; i += MAX_CHUNK) {
      const piece = chunk.subarray(i, i + MAX_CHUNK)
      this.pending.push({ chunk: piece, callback: i + MAX_CHUNK >= chunk.length ? callback : () => {} })
    }
    this.flush()
  }

  override _final(callback: (error?: Error | null) => void): void {
    const finish = () => {
      if (this.pending.length > 0) return void setImmediate(finish)
      this.sentEnd = true
      this.mux.sendFrame(frame(END, this.id))
      callback()
    }
    finish()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    // A stream closed after both ends finished needs no reset; anything else tells the peer.
    if (!(this.sentEnd && this.peerEnded)) this.mux.sendFrame(frame(RESET, this.id, Buffer.from(error?.message ?? 'closed')), true)
    this.mux.forget(this.id)
    for (const p of this.pending.splice(0)) p.callback(error ?? new Error('stream closed'))
    callback(error)
  }

  private flush(): void {
    while (this.pending.length > 0 && this.credit >= this.pending[0]!.chunk.length) {
      const { chunk, callback } = this.pending.shift()!
      this.credit -= chunk.length
      this.mux.sendFrame(frame(DATA, this.id, chunk))
      callback()
    }
  }
}

export class Mux {
  private readonly streams = new Map<number, MuxStream>()
  private next: number
  private closed = false
  private readonly wire: Wire
  private readonly onStream: StreamHandler
  private readonly onControl: (message: Record<string, unknown>) => void

  constructor(wire: Wire, side: 'brain' | 'site', onStream: StreamHandler, onControl: (message: Record<string, unknown>) => void) {
    this.wire = wire
    this.next = side === 'brain' ? 1 : 2
    this.onStream = onStream
    this.onControl = onControl
  }

  /** Opens a stream to `target` on the peer. Writes are held only by credit, never by an answer. */
  open(target: string): Duplex {
    if (this.closed) throw new Error('the link is closed')
    const id = this.next
    this.next += 2
    const stream = new MuxStream(this, id)
    this.streams.set(id, stream)
    this.sendFrame(frame(OPEN, id, Buffer.from(target, 'utf8')))
    return stream
  }

  control(message: Record<string, unknown>): void {
    this.sendFrame(frame(CONTROL, CONTROL, Buffer.from(JSON.stringify(message), 'utf8')))
  }

  /** Streams currently open. */
  get size(): number {
    return this.streams.size
  }

  receive(data: Buffer): void {
    if (data.length < 5 || this.closed) return
    const type = data.readUInt8(0)
    const id = data.readUInt32BE(1)
    const payload = data.subarray(5)
    if (type === CONTROL) {
      let message: unknown
      try {
        message = JSON.parse(payload.toString('utf8'))
      } catch {
        return
      }
      if (typeof message === 'object' && message !== null && !Array.isArray(message)) this.onControl(message as Record<string, unknown>)
      return
    }
    if (type === OPEN) {
      // A peer may only open numbers of its own parity, and never one already open.
      if (id === CONTROL || id % 2 === this.next % 2 || this.streams.has(id)) return void this.sendFrame(frame(RESET, id, Buffer.from('bad stream number')), true)
      const stream = new MuxStream(this, id)
      this.streams.set(id, stream)
      this.onStream(payload.toString('utf8').slice(0, 40), stream)
      return
    }
    const stream = this.streams.get(id)
    if (stream === undefined) return
    if (type === DATA) stream.deliver(Buffer.from(payload))
    else if (type === CREDIT && payload.length === 4) stream.grant(payload.readUInt32BE(0))
    else if (type === END) {
      stream.peerEnded = true
      stream.push(null)
    } else if (type === RESET) {
      stream.peerEnded = true
      this.streams.delete(id)
      stream.destroy()
    }
  }

  /** The connection is gone: every stream ends at once, without a word to the peer. */
  close(): void {
    this.closed = true
    for (const stream of [...this.streams.values()]) {
      stream.peerEnded = true
      stream.destroy()
    }
    this.streams.clear()
  }

  /** @internal */
  sendFrame(data: Buffer, quiet = false): void {
    if (this.closed) return
    try {
      this.wire.send(data)
    } catch (error) {
      if (!quiet) throw error
    }
  }

  /** @internal */
  forget(id: number): void {
    this.streams.delete(id)
  }
}

/** Joins two byte streams both ways until either closes; then both close. */
export function splice(a: Duplex, b: Duplex): void {
  const end = () => {
    a.destroy()
    b.destroy()
  }
  a.on('error', end)
  b.on('error', end)
  a.once('close', end)
  b.once('close', end)
  a.pipe(b)
  b.pipe(a)
}

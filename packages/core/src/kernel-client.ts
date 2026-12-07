import { readFileSync } from 'node:fs'
import net from 'node:net'
import {
  type DaemonPaths,
  type MethodName,
  type MethodParams,
  type MethodResult,
  FrameDecoder,
  encodeFrame,
  methods,
  newNonce,
  proof,
  verifyProof,
} from '@daemon/contract'

/**
 * Host-side client of the kernel's named-pipe RPC. All durable changes go through here. A client
 * from `connectTo` outlives the kernel it first reached: when the kernel restarts, the next call dials
 * the new one with its new key. A call that was in flight is rejected, never sent twice.
 */
export class KernelClient {
  private connection: Connection
  private readonly redial: (() => Promise<Connection>) | null
  private readonly hooks: Array<() => Promise<void>> = []
  private reconnecting: Promise<void> | null = null
  private inHooks = false
  private closed = false

  private constructor(connection: Connection, redial: (() => Promise<Connection>) | null) {
    this.connection = connection
    this.redial = redial
  }

  /** Connects with the key the running kernel wrote to `rpc.key`. */
  static async connectTo(paths: DaemonPaths, timeoutMs?: number): Promise<KernelClient> {
    const dial = () => Connection.open(paths.pipeName, readFileSync(paths.rpcKeyFile, 'utf8').trim(), timeoutMs)
    return new KernelClient(await dial(), dial)
  }

  static async connect(pipeName: string, key: string, timeoutMs?: number): Promise<KernelClient> {
    return new KernelClient(await Connection.open(pipeName, key, timeoutMs), null)
  }

  /** Runs after a new kernel answered and before the call that found it: what the new kernel must be told. */
  onReconnect(hook: () => Promise<void>): void {
    this.hooks.push(hook)
  }

  async call<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    if (!this.connection.alive) await this.reconnect()
    const result = await this.connection.call(method, params)
    return methods[method].result.parse(result) as MethodResult<M>
  }

  close(): void {
    this.closed = true
    this.connection.close()
  }

  private reconnect(): Promise<void> {
    // Lost again while the hooks run: a hook that waited here would wait for itself.
    if (this.inHooks) return Promise.reject(connectionClosed())
    this.reconnecting ??= this.dialAgain().finally(() => { this.reconnecting = null })
    return this.reconnecting
  }

  private async dialAgain(): Promise<void> {
    if (this.closed || this.redial === null) throw connectionClosed()
    let connection: Connection
    try {
      connection = await this.redial()
    } catch (error) {
      throw connectionClosed(error)
    }
    this.connection = connection
    if (this.closed) {
      connection.close()
      throw connectionClosed()
    }
    this.inHooks = true
    try {
      for (const hook of this.hooks) await hook().catch(() => {})
    } finally {
      this.inHooks = false
    }
  }
}

/** One authenticated connection to one kernel. */
class Connection {
  alive = true
  private readonly socket: net.Socket
  private readonly reader: FrameReader
  private readonly pending = new Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void }>()
  private nextId = 1

  private constructor(socket: net.Socket, reader: FrameReader) {
    this.socket = socket
    this.reader = reader
    void this.routeResponses()
  }

  static async open(pipeName: string, key: string, timeoutMs = 5000): Promise<Connection> {
    const socket = net.connect(pipeName)
    socket.setEncoding('utf8')
    const reader = new FrameReader(socket)
    const timer = setTimeout(() => socket.destroy(new Error('kernel handshake timed out')), timeoutMs)
    try {
      const clientNonce = newNonce()
      socket.write(encodeFrame({ type: 'hello', nonce: clientNonce }))
      const challenge = await reader.next() as { type?: string, nonce?: string, proof?: unknown }
      if (challenge.type !== 'challenge' || typeof challenge.nonce !== 'string' || !verifyProof(key, 'server', clientNonce, challenge.proof)) {
        throw new Error('kernel failed to prove the RPC key')
      }
      socket.write(encodeFrame({ type: 'auth', proof: proof(key, 'client', challenge.nonce) }))
      const ready = await reader.next() as { type?: string }
      if (ready.type !== 'ready') throw new Error('kernel refused the handshake')
      return new Connection(socket, reader)
    } catch (error) {
      socket.destroy()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  call(method: MethodName, params: unknown): Promise<unknown> {
    if (!this.alive) return Promise.reject(connectionClosed())
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.write(encodeFrame({ id, method, params }))
    })
  }

  close(): void {
    this.socket.end()
  }

  private async routeResponses(): Promise<void> {
    try {
      for (;;) {
        const frame = await this.reader.next() as { id: number, ok: boolean, result?: unknown, error?: { code: string, message: string } }
        const waiter = this.pending.get(frame.id)
        this.pending.delete(frame.id)
        if (!waiter) continue
        if (frame.ok) waiter.resolve(frame.result)
        else waiter.reject(new KernelError(frame.error?.code ?? 'failed', frame.error?.message ?? ''))
      }
    } catch (error) {
      this.alive = false
      this.socket.destroy()
      for (const waiter of this.pending.values()) waiter.reject(connectionClosed(error))
      this.pending.clear()
    }
  }
}

function connectionClosed(cause?: unknown): Error {
  const why = cause instanceof Error && cause.message !== 'kernel connection closed' ? ` (${cause.message})` : ''
  return new Error(`kernel connection closed${why}`, { cause })
}

export class KernelError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.code = code
  }
}

/** Turns a socket into a sequence of parsed frames; `next()` rejects once the socket closes. */
class FrameReader {
  private readonly frames: unknown[] = []
  private readonly waiters: Array<{ resolve: (f: unknown) => void, reject: (e: Error) => void }> = []
  private closed: Error | null = null

  constructor(socket: net.Socket) {
    const decoder = new FrameDecoder()
    socket.on('data', (chunk: string) => {
      for (const frame of decoder.push(chunk)) {
        const waiter = this.waiters.shift()
        if (waiter) waiter.resolve(frame)
        else this.frames.push(frame)
      }
    })
    const fail = (error?: Error) => {
      this.closed = error ?? new Error('kernel connection closed')
      for (const waiter of this.waiters.splice(0)) waiter.reject(this.closed)
    }
    socket.on('error', fail)
    socket.on('close', () => fail())
  }

  next(): Promise<unknown> {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift())
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }
}

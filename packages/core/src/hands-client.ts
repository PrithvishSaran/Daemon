import { readFileSync } from 'node:fs'
import net from 'node:net'
import { type EgressTripwire, type HandsChild, type HandsReply, type HandsRequest, type ToolsProbe, encodeFrame, newNonce, proof, verifyProof, type LegObservation, type MeasureKind, type WorkCommit } from '@daemon/contract'

/**
 * Host-side client of the hands daemon's pipe. `spawn` starts an ACP child for a
 * Ticket; `attach` opens a second connection that becomes that child's stdio, so the relay speaks
 * ACP over it directly.
 */
export class HandsClient {
  private readonly socket: net.Socket
  private readonly lines: LineReader

  private constructor(socket: net.Socket, lines: LineReader) {
    this.socket = socket
    this.lines = lines
  }

  static async connect(target: HandsTarget, timeoutMs = 5000): Promise<HandsClient> {
    const { socket, lines } = await open(target, timeoutMs)
    return new HandsClient(socket, lines)
  }

  /** A connection that is the child's stdio from the moment this resolves. */
  static async attach(target: HandsTarget, spawnId: string, timeoutMs = 5000): Promise<net.Socket> {
    const { socket, lines } = await open(target, timeoutMs)
    socket.write(encodeFrame({ op: 'attach', spawnId } satisfies HandsRequest))
    const reply = JSON.parse(await lines.next()) as HandsReply
    if (!reply.ok) {
      socket.destroy()
      throw new HandsError(reply.error.code, reply.error.message)
    }
    lines.release()
    return socket
  }

  async spawn(request: Omit<Extract<HandsRequest, { op: 'spawn' }>, 'op'>): Promise<{ spawnId: string, pid: number | null }> {
    const reply = await this.request({ op: 'spawn', ...request })
    return reply as { spawnId: string, pid: number | null }
  }

  /** Runs a check command in the Ticket's worktree in the hands world. */
  async exec(request: Omit<Extract<HandsRequest, { op: 'exec' }>, 'op'>): Promise<{ exitCode: number | null, output: string, timedOut: boolean, ms: number }> {
    return await this.request({ op: 'exec', ...request }) as { exitCode: number | null, output: string, timedOut: boolean, ms: number }
  }

  /** A watch probe in a site's folder. */
  async watch(request: Omit<Extract<HandsRequest, { op: 'watch' }>, 'op'>): Promise<{ exitCode: number | null, output: string, timedOut: boolean, ms: number }> {
    return await this.request({ op: 'watch', ...request }) as { exitCode: number | null, output: string, timedOut: boolean, ms: number }
  }

  /** Field notes' fixed-template probe: which tools this world has, by name. */
  async probeTools(names: readonly string[]): Promise<ToolsProbe> {
    return ((await this.request({ op: 'probe', kind: 'tools', names: [...names] })) as { probe: ToolsProbe }).probe
  }

  /** A fixed read-only template over a path on the hands' machine; null when the path is not there. */
  /** The egress tripwire, run as the worker principal. */
  async egress(proxyPort: number): Promise<EgressTripwire> {
    return ((await this.request({ op: 'egress', proxyPort })) as { egress: EgressTripwire }).egress
  }

  async measure(kind: MeasureKind, path: string): Promise<Record<string, unknown> | null> {
    return ((await this.request({ op: 'measure', kind, path })) as { measured: Record<string, unknown> | null }).measured
  }

  /** Makes the Ticket's work folder ready and returns it, as a path on the hands' machine. */
  async workPrepare(request: Omit<Extract<HandsRequest, { op: 'work-prepare' }>, 'op'>): Promise<string> {
    return ((await this.request({ op: 'work-prepare', ...request })) as { work: string }).work
  }

  async workLocate(ticketId: string): Promise<string> {
    return ((await this.request({ op: 'work-locate', ticketId })) as { work: string }).work
  }

  async workCommit(request: Omit<Extract<HandsRequest, { op: 'work-commit' }>, 'op'>): Promise<WorkCommit | null> {
    return ((await this.request({ op: 'work-commit', ...request })) as { commit: WorkCommit | null }).commit
  }

  async workObserve(ticketId: string, dshSessionId: string): Promise<LegObservation> {
    return ((await this.request({ op: 'work-observe', ticketId, dshSessionId })) as { observation: LegObservation }).observation
  }

  async workLog(ticketId: string, dshSessionId: string, offset: number, max: number): Promise<{ chunk: string, size: number }> {
    return await this.request({ op: 'work-log', ticketId, dshSessionId, offset, max }) as unknown as { chunk: string, size: number }
  }

  async kill(spawnId: string): Promise<boolean> {
    return ((await this.request({ op: 'kill', spawnId })) as { killed: boolean }).killed
  }

  async list(): Promise<readonly HandsChild[]> {
    return ((await this.request({ op: 'list' })) as { children: readonly HandsChild[] }).children
  }

  close(): void {
    this.socket.end()
  }

  private async request(request: HandsRequest): Promise<HandsReply> {
    this.socket.write(encodeFrame(request))
    const reply = JSON.parse(await this.lines.next()) as HandsReply
    if (!reply.ok) throw new HandsError(reply.error.code, reply.error.message)
    return reply
  }
}

export class HandsError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.code = code
  }
}

/**
 * Where hands operations go: this machine's hands daemon (its `HandsPaths`), or a remote site's,
 * through the kernel's `sites` pipe. Both speak the same protocol after the handshake.
 */
export interface HandsTarget {
  readonly pipeName: string
  readonly keyFile: string
  /** Set for a remote machine: the pipe is the kernel's `sites` pipe and this names the machine. */
  readonly site?: string
}

/** An authenticated connection to a hands daemon, before any request: what the site link bridges to a stream. */
export async function openHandsSocket(target: HandsTarget, timeoutMs = 5000): Promise<net.Socket> {
  const { socket, lines } = await open(target, timeoutMs)
  lines.release()
  return socket
}

/**
 * A `chrome` stream to a remote site through the kernel's `sites` pipe: the bytes after `ready` are
 * the site's answer (a header line, then its owner's Chrome DevTools, if they share it).
 */
export async function openSiteChrome(target: HandsTarget & { readonly site: string }, timeoutMs = 5000): Promise<net.Socket> {
  const { socket, lines } = await open(target, timeoutMs, 'chrome')
  lines.release()
  return socket
}

async function open(target: HandsTarget, timeoutMs: number, stream: 'hands' | 'chrome' = 'hands'): Promise<{ socket: net.Socket, lines: LineReader }> {
  const key = readFileSync(target.keyFile, 'utf8').trim()
  const socket = net.connect(target.pipeName)
  const lines = new LineReader(socket)
  const timer = setTimeout(() => socket.destroy(new Error('hands handshake timed out')), timeoutMs)
  try {
    const nonce = newNonce()
    socket.write(encodeFrame({ type: 'hello', nonce }))
    const challenge = JSON.parse(await lines.next()) as { type?: string, nonce?: string, proof?: unknown }
    if (challenge.type !== 'challenge' || typeof challenge.nonce !== 'string' || !verifyProof(key, 'server', nonce, challenge.proof)) {
      throw new Error('hands daemon failed to prove the pipe key')
    }
    socket.write(encodeFrame({ type: 'auth', proof: proof(key, 'client', challenge.nonce) }))
    if ((JSON.parse(await lines.next()) as { type?: string }).type !== 'ready') throw new Error('hands daemon refused the handshake')
    if (target.site !== undefined) {
      socket.write(encodeFrame({ type: 'site', site: target.site, ...stream === 'chrome' ? { target: 'chrome' } : {} }))
      const answer = JSON.parse(await lines.next()) as { type?: string, reason?: string }
      if (answer.type !== 'ready') throw new HandsError('site-offline', answer.reason ?? `${target.site} is not linked`)
    }
    return { socket, lines }
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Reads newline-terminated frames from raw bytes; `release` hands any unread bytes back to the socket. */
class LineReader {
  private readonly socket: net.Socket
  private buffer = Buffer.alloc(0)
  private waiting: Array<{ resolve: (line: string) => void, reject: (error: Error) => void }> = []
  private closed: Error | null = null
  private readonly onData = (chunk: Buffer) => {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.drain()
  }

  constructor(socket: net.Socket) {
    this.socket = socket
    socket.on('data', this.onData)
    socket.once('close', () => {
      this.closed = new Error('hands connection closed')
      for (const w of this.waiting.splice(0)) w.reject(this.closed)
    })
    socket.on('error', () => {})
  }

  next(): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(this.closed)
      this.waiting.push({ resolve, reject })
      this.drain()
    })
  }

  release(): void {
    this.socket.pause()
    this.socket.off('data', this.onData)
    if (this.buffer.length > 0) this.socket.unshift(this.buffer)
    this.buffer = Buffer.alloc(0)
  }

  private drain(): void {
    while (this.waiting.length > 0) {
      const newline = this.buffer.indexOf(0x0a)
      if (newline < 0) return
      const line = this.buffer.subarray(0, newline).toString('utf8')
      this.buffer = this.buffer.subarray(newline + 1)
      this.waiting.shift()!.resolve(line)
    }
  }
}

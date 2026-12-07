import net from 'node:net'
import { type HandsReply, HandsRequestSchema, MAX_FRAME_BYTES, encodeFrame, listenPipe, newNonce, proof, verifyProof } from '@daemon/contract'
import type { Children } from './children.ts'
import { HandsRefused } from './children.ts'
import { execCommand, watchCommand } from './exec.ts'
import { egressTripwire } from './egress.ts'
import { measurePath } from './measure.ts'
import { probeTools } from './probe.ts'
import { commitWork, logChunk, observeWork, prepareWork, workDir } from './work.ts'

const HANDSHAKE_TIMEOUT_MS = 5000

/**
 * The hands daemon's pipe. The same key handshake as the kernel (server proves first),
 * then newline-delimited control frames. An `attach` frame turns the connection into the child's
 * raw stdio, so the host speaks ACP to the child as if it had spawned it.
 */
export class HandsServer {
  private readonly server: net.Server
  private readonly sockets = new Set<net.Socket>()

  private constructor(server: net.Server) {
    this.server = server
  }

  static async listen(pipeName: string, key: string, children: Children): Promise<HandsServer> {
    const server = net.createServer()
    const hands = new HandsServer(server)
    server.on('connection', (socket) => {
      hands.sockets.add(socket)
      socket.once('close', () => hands.sockets.delete(socket))
      handleConnection(socket, key, children)
    })
    await listenPipe(server, pipeName)
    return hands
  }

  close(): Promise<void> {
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()))
    for (const socket of this.sockets) socket.destroy()
    return closed
  }
}

function handleConnection(socket: net.Socket, key: string, children: Children): void {
  socket.on('error', () => {})
  // Bytes, not text: a character split across two chunks must be decoded whole, and what follows an attach passes on raw.
  let buffer = Buffer.alloc(0)
  let stage: 'hello' | 'auth' | 'ready' = 'hello'
  let serverNonce = ''
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS)
  // Commands started for this connection die with it (a dropped link kills an exec in flight).
  const gone = new AbortController()
  socket.once('close', () => {
    clearTimeout(timer)
    gone.abort()
  })
  const reply = (frame: unknown) => socket.write(encodeFrame(frame))

  const onData = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_FRAME_BYTES) return void socket.destroy()
    let newline = buffer.indexOf(0x0a)
    while (newline >= 0) {
      const line = buffer.subarray(0, newline).toString('utf8')
      buffer = buffer.subarray(newline + 1)
      newline = buffer.indexOf(0x0a)
      let frame: { type?: unknown, nonce?: unknown, proof?: unknown }
      try {
        frame = JSON.parse(line)
      } catch {
        return void socket.destroy()
      }
      if (stage === 'hello') {
        if (frame.type !== 'hello' || typeof frame.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(frame.nonce)) return void socket.destroy()
        serverNonce = newNonce()
        reply({ type: 'challenge', nonce: serverNonce, proof: proof(key, 'server', frame.nonce) })
        stage = 'auth'
        continue
      }
      if (stage === 'auth') {
        if (frame.type !== 'auth' || !verifyProof(key, 'client', serverNonce, frame.proof)) return void socket.destroy()
        clearTimeout(timer)
        stage = 'ready'
        reply({ type: 'ready' })
        continue
      }
      const request = HandsRequestSchema.safeParse(frame)
      if (!request.success) return void reply(refusal('invalid-request', request.error.message))
      try {
        if (request.data.op === 'attach') {
          children.assertAttachable(request.data.spawnId)
          // From here on the connection is the child's stdio; nothing after the frame was ours.
          socket.pause()
          socket.off('data', onData)
          reply({ ok: true, attached: true } satisfies HandsReply)
          if (buffer.length > 0) socket.unshift(buffer)
          children.attach(request.data.spawnId, socket)
          return
        }
        if (request.data.op === 'exec') {
          // Replies stay in order: a client waits for each reply before its next request.
          void execCommand(children.paths, request.data, gone.signal).then(result => reply({ ok: true, ...result } satisfies HandsReply))
          continue
        }
        if (request.data.op === 'watch') {
          void watchCommand(children.paths, request.data, gone.signal).then(result => reply({ ok: true, ...result } satisfies HandsReply))
          continue
        }
        if (request.data.op === 'egress') {
          void egressTripwire(request.data.proxyPort).then(egress => reply({ ok: true, egress } satisfies HandsReply))
          continue
        }
        if (request.data.op === 'probe') {
          void probeTools(request.data.names).then(
            probe => reply({ ok: true, probe } satisfies HandsReply),
            (error: unknown) => reply(refusal('failed', error instanceof Error ? error.message : String(error))),
          )
          continue
        }
        const paths = children.paths
        if (request.data.op === 'measure') reply({ ok: true, measured: measurePath(request.data.kind, request.data.path) } satisfies HandsReply)
        else if (request.data.op === 'work-prepare') reply({ ok: true, work: prepareWork(paths, request.data) } satisfies HandsReply)
        else if (request.data.op === 'work-locate') reply({ ok: true, work: workDir(paths, request.data.ticketId) } satisfies HandsReply)
        else if (request.data.op === 'work-commit') reply({ ok: true, commit: commitWork(paths, request.data) } satisfies HandsReply)
        else if (request.data.op === 'work-observe') reply({ ok: true, observation: observeWork(paths, request.data.ticketId, request.data.dshSessionId) } satisfies HandsReply)
        else if (request.data.op === 'work-log') reply({ ok: true, ...logChunk(paths, request.data.ticketId, request.data.dshSessionId, request.data.offset, request.data.max) } satisfies HandsReply)
        else if (request.data.op === 'spawn') reply({ ok: true, ...children.spawn(request.data) } satisfies HandsReply)
        else if (request.data.op === 'kill') reply({ ok: true, killed: children.kill(request.data.spawnId) } satisfies HandsReply)
        else reply({ ok: true, children: children.list() } satisfies HandsReply)
      } catch (error) {
        if (error instanceof HandsRefused) reply(refusal(error.code, error.message))
        else reply(refusal('failed', error instanceof Error ? error.message : String(error)))
      }
    }
  }
  socket.on('data', onData)
}

function refusal(code: string, message: string): HandsReply {
  return { ok: false, error: { code, message } }
}

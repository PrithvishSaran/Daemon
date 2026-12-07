import net from 'node:net'
import {
  type HandshakeFrame,
  type MethodName,
  type ResponseFrame,
  FrameDecoder,
  encodeFrame,
  isMethodName,
  listenPipe,
  methods,
  newNonce,
  proof,
  verifyProof,
} from '@daemon/contract'
import { z } from 'zod'

/** One synchronous implementation per RPC method; params arrive already validated. */
export type Handlers = {
  [M in MethodName]: (params: z.output<typeof methods[M]['params']>) => z.input<typeof methods[M]['result']> | Promise<z.input<typeof methods[M]['result']>>
}

const HANDSHAKE_TIMEOUT_MS = 5000

/**
 * The kernel's named-pipe endpoint. `listenRpc` binds the pipe first, which also makes this the only
 * kernel for its home (a second one fails to bind). Connections are refused until `serve` is called.
 */
export class RpcEndpoint {
  private readonly server: net.Server
  private readonly sockets = new Set<net.Socket>()
  private serving: { key: string, handlers: Handlers } | null = null

  private constructor(server: net.Server) {
    this.server = server
    server.on('connection', (socket) => {
      if (!this.serving) return void socket.destroy()
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
      handleConnection(socket, this.serving.key, this.serving.handlers)
    })
  }

  static async listen(pipeName: string): Promise<RpcEndpoint> {
    const server = net.createServer()
    await listenPipe(server, pipeName)
    return new RpcEndpoint(server)
  }

  serve(key: string, handlers: Handlers): void {
    this.serving = { key, handlers }
  }

  /** Stops accepting and drops open connections, so a long-lived client cannot hold up shutdown. */
  close(): Promise<void> {
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()))
    for (const socket of this.sockets) socket.destroy()
    return closed
  }
}

/** Handshake (hello → challenge → auth → ready), then request/response frames in order. */
function handleConnection(socket: net.Socket, key: string, handlers: Handlers): void {
  socket.setEncoding('utf8')
  socket.on('error', () => {})
  const decoder = new FrameDecoder()
  let stage: 'hello' | 'auth' | 'ready' = 'hello'
  let serverNonce = ''
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS)
  socket.on('close', () => clearTimeout(timer))

  const send = (frame: HandshakeFrame | ResponseFrame) => socket.write(encodeFrame(frame))
  // Responses leave in request order, also when a handler is async.
  let replies: Promise<void> = Promise.resolve()

  socket.on('data', (chunk: string) => {
    let frames: unknown[]
    try {
      frames = decoder.push(chunk)
    } catch {
      socket.destroy()
      return
    }
    for (const frame of frames) {
      if (stage === 'ready') {
        const response = dispatch(frame, handlers)
        if (!response) return void socket.destroy()
        if (response instanceof Promise) replies = replies.then(async () => { send(await response) })
        else replies = replies.then(() => { send(response) })
      } else if (stage === 'hello' && HelloFrame.safeParse(frame).success) {
        serverNonce = newNonce()
        send({ type: 'challenge', nonce: serverNonce, proof: proof(key, 'server', (frame as { nonce: string }).nonce) })
        stage = 'auth'
      } else if (stage === 'auth' && verifyProof(key, 'client', serverNonce, (frame as { proof?: unknown }).proof)) {
        clearTimeout(timer)
        stage = 'ready'
        send({ type: 'ready' })
      } else {
        return void socket.destroy()
      }
    }
  })
}

const HelloFrame = z.object({ type: z.literal('hello'), nonce: z.string().regex(/^[0-9a-f]{32}$/) }).strict()
const RequestFrame = z.object({ id: z.number().int().nonnegative(), method: z.string(), params: z.unknown() }).strict()

/** Returns `null` for a frame that is not a request at all; the caller then drops the connection. */
function dispatch(frame: unknown, handlers: Handlers): ResponseFrame | Promise<ResponseFrame> | null {
  const request = RequestFrame.safeParse(frame)
  if (!request.success) return null
  const { id, method } = request.data
  if (!isMethodName(method)) return { id, ok: false, error: { code: 'unknown-method', message: method } }
  const params = methods[method].params.safeParse(request.data.params ?? {})
  if (!params.success) return { id, ok: false, error: { code: 'invalid-params', message: z.prettifyError(params.error) } }
  const failed = (error: unknown): ResponseFrame => {
    // Errors that carry a code (e.g. an outbox refusal) keep it, so callers can act on it.
    const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'failed'
    return { id, ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } }
  }
  try {
    const handler = handlers[method] as (p: unknown) => unknown
    const result = handler(params.data)
    if (result instanceof Promise) return result.then(value => ({ id, ok: true, result: value }) as ResponseFrame, failed)
    return { id, ok: true, result }
  } catch (error) {
    return failed(error)
  }
}

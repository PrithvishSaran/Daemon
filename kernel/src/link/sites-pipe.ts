import net from 'node:net'
import type { Duplex } from 'node:stream'
import { MAX_FRAME_BYTES, encodeFrame, listenPipe, newNonce, proof, verifyProof } from '@daemon/contract'
import { splice } from '@daemon/link'

/**
 * The `sites` pipe: how the relay in the host reaches a remote site's hands. The same
 * key handshake as the hands daemon's pipe (the server proves first), keyed with the kernel's
 * per-boot `rpc.key`; then one frame names the machine, and the kernel splices the connection to a
 * new `hands` stream on that machine's link. From there on the bytes are the hands protocol itself,
 * answered by the site's own hands daemon. A frame with `target: 'chrome'` gets a `chrome` stream
 * instead: the owner's own Chrome on that machine, if they share it.
 */

const HANDSHAKE_MS = 5000

export type SiteStream = 'hands' | 'chrome'
type Open = (site: string, target: SiteStream) => Duplex | { refused: string }

export async function listenSitesPipe(pipeName: string, key: () => string, open: Open): Promise<net.Server> {
  const server = net.createServer(socket => handle(socket, key(), open))
  await listenPipe(server, pipeName)
  return server
}

function handle(socket: net.Socket, key: string, open: Open): void {
  socket.on('error', () => {})
  let buffer = ''
  let stage: 'hello' | 'auth' | 'site' = 'hello'
  let serverNonce = ''
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS)
  socket.once('close', () => clearTimeout(timer))
  const onData = (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    if (buffer.length > MAX_FRAME_BYTES) return void socket.destroy()
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      let frame: { type?: unknown, nonce?: unknown, proof?: unknown, site?: unknown, target?: unknown }
      try {
        frame = JSON.parse(line)
      } catch {
        return void socket.destroy()
      }
      if (stage === 'hello') {
        if (frame.type !== 'hello' || typeof frame.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(frame.nonce)) return void socket.destroy()
        serverNonce = newNonce()
        socket.write(encodeFrame({ type: 'challenge', nonce: serverNonce, proof: proof(key, 'server', frame.nonce) }))
        stage = 'auth'
        continue
      }
      if (stage === 'auth') {
        if (frame.type !== 'auth' || !verifyProof(key, 'client', serverNonce, frame.proof)) return void socket.destroy()
        stage = 'site'
        socket.write(encodeFrame({ type: 'ready' }))
        continue
      }
      clearTimeout(timer)
      socket.off('data', onData)
      if (frame.type !== 'site' || typeof frame.site !== 'string') return void socket.destroy()
      if (frame.target !== undefined && frame.target !== 'chrome') return void socket.destroy()
      const stream = open(frame.site, frame.target === 'chrome' ? 'chrome' : 'hands')
      if ('refused' in stream) {
        socket.end(encodeFrame({ type: 'refused', reason: stream.refused }))
        return
      }
      socket.write(encodeFrame({ type: 'ready' }))
      // The site answers from here on; anything already sent goes along.
      if (buffer.length > 0) stream.write(Buffer.from(buffer, 'utf8'))
      splice(socket, stream)
      return
    }
  }
  socket.on('data', onData)
}

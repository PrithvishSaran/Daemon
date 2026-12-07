import { isAbsolute, relative, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import { type FolderOffer, MAX_FRAME_BYTES, encodeFrame } from '@daemon/contract'

/**
 * The site's own check on what the brain asks of its hands. Control frames from
 * the brain are read line by line until one attaches to a child, after which the stream is that
 * child's stdio and passes untouched. A frame that names a folder this machine did not offer, or
 * asks for direct mode on a folder offered read-only, is answered with a refusal here and never
 * reaches the hands daemon. The hands daemon's own checks (a spawn or exec stays in its Ticket's
 * folder) still apply behind this.
 */

type Frame = Record<string, unknown> & { op?: unknown }

export function guardHands(brain: Duplex, hands: Duplex, offers: () => readonly FolderOffer[]): void {
  // Bytes, not text: a character split across two chunks must be decoded whole, and what follows an attach passes on raw.
  let buffer = Buffer.alloc(0)
  const end = () => {
    brain.destroy()
    hands.destroy()
  }
  brain.on('error', end)
  hands.on('error', end)
  brain.once('close', end)
  hands.once('close', end)
  hands.pipe(brain)
  const onData = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_FRAME_BYTES) return end()
    let newline = buffer.indexOf(0x0a)
    while (newline >= 0) {
      const line = buffer.subarray(0, newline).toString('utf8')
      buffer = buffer.subarray(newline + 1)
      newline = buffer.indexOf(0x0a)
      let frame: Frame
      try {
        frame = JSON.parse(line) as Frame
      } catch {
        return end()
      }
      const refused = refusal(frame, offers())
      if (refused !== null) {
        brain.write(encodeFrame({ ok: false, error: { code: 'not-offered', message: refused } }))
        continue
      }
      hands.write(`${line}\n`)
      if (frame.op === 'attach') {
        // From here the stream is the child's stdio.
        brain.off('data', onData)
        if (buffer.length > 0) hands.write(buffer)
        brain.pipe(hands)
        return
      }
    }
  }
  brain.on('data', onData)
}

/** Why a frame may not reach this machine's hands, or null. */
export function refusal(frame: Frame, offers: readonly FolderOffer[]): string | null {
  const offered = (path: unknown) => (typeof path === 'string' ? offers.find(o => same(o.path, path)) ?? null : null)
  const insideOffer = (path: unknown) => typeof path === 'string' && offers.some(o => within(o.path, path))
  switch (frame.op) {
    case 'work-prepare': {
      const ws = frame.workspace as { attached?: unknown, mode?: unknown } | undefined
      if (ws?.attached === null || ws?.attached === undefined) return null
      const offer = offered(ws.attached)
      if (offer === null) return `${String(ws.attached)} is not a folder this machine offers`
      if (ws.mode === 'direct' && offer.access !== 'write') return `${offer.path} is offered read-only: copy mode only`
      return null
    }
    case 'work-commit': return offered(frame.attached) === null ? `${String(frame.attached)} is not a folder this machine offers` : null
    case 'watch': return insideOffer(frame.cwd) ? null : `${String(frame.cwd)} is not inside a folder this machine offers`
    case 'measure': return insideOffer(frame.path) ? null : `${String(frame.path)} is not inside a folder this machine offers`
    default: return null
  }
}

function norm(path: string): string {
  const p = resolve(path)
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function same(a: string, b: string): boolean {
  return norm(a) === norm(b)
}

function within(parent: string, child: string): boolean {
  const rel = relative(norm(parent), norm(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

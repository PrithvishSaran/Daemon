import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Mutual challenge-response over the per-boot key in `rpc.key`.
 *
 * Node cannot set a named pipe's DACL, so the default one applies (owner, SYSTEM and Administrators
 * full; Everyone read-only). The handshake makes RPC require the key, which only principals that can
 * read the owner's profile hold. The server proves the key first, so a client never sends its proof
 * to a squatted pipe.
 */

export type HandshakeRole = 'server' | 'client'

export function newNonce(): string {
  return randomBytes(16).toString('hex')
}

export function newKey(): string {
  return randomBytes(32).toString('hex')
}

export function proof(key: string, role: HandshakeRole, nonce: string): string {
  return createHmac('sha256', key).update(`${role}:${nonce}`).digest('hex')
}

export function verifyProof(key: string, role: HandshakeRole, nonce: string, candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false
  const expected = Buffer.from(proof(key, role, nonce), 'hex')
  const actual = Buffer.from(candidate, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

import { randomBytes, randomInt } from 'node:crypto'

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
/** Crockford-style alphabet: no I, L, O or U, so codes read back unambiguously. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** `p_` + 10 base32 characters. */
export function personId(): string {
  return `p_${Array.from({ length: 10 }, () => BASE32[randomInt(32)]).join('')}`
}

/** `s_` + 10 base32 characters. */
export function siteId(): string {
  return `s_${Array.from({ length: 10 }, () => BASE32[randomInt(32)]).join('')}`
}

/** An 8-character pairing code from a cryptographic source, shown as `ABCD-1234`. */
export function pairingCode(): string {
  const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(32)]).join('')
  return `${chars.slice(0, 4)}-${chars.slice(4)}`
}

/** UUID v7 (RFC 9562): 48-bit millisecond timestamp, then random bits; sorts by creation time. */
export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(nowMs, 0, 6)
  bytes[6] = 0x70 | (bytes[6]! & 0x0f)
  bytes[8] = 0x80 | (bytes[8]! & 0x3f)
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

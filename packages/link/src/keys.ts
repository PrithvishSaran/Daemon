import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'

/**
 * A site's Ed25519 key. The brain keeps only public halves, so a backup holds no
 * secret; the private half stays under the owner's profile on the site.
 */

export interface SiteKeyPair {
  /** PKCS#8 PEM; never leaves the site. */
  readonly privatePem: string
  /** SPKI DER, base64: what the brain stores. */
  readonly publicKey: string
}

export function newSiteKey(): SiteKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }
}

export function publicOf(privatePem: string): string {
  return createPublicKey(createPrivateKey(privatePem)).export({ type: 'spki', format: 'der' }).toString('base64')
}

/** `7f3a-91c2`: what the owner compares on both machines after a join. */
export function fingerprint(publicKey: string): string {
  const hex = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex')
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`
}

/** What a site signs at every connection: the hub's nonce bound to the deployment, its key and the epoch it has seen. */
export function challengeText(input: { nonce: string, deployment: string, publicKey: string, epochSeen: number }): Buffer {
  return Buffer.from(`daemon-link/1\n${input.nonce}\n${input.deployment}\n${fingerprint(input.publicKey)}\n${input.epochSeen}`, 'utf8')
}

export function signWith(privatePem: string, data: Buffer): string {
  return sign(null, data, createPrivateKey(privatePem)).toString('base64')
}

export function verifyWith(publicKey: string, data: Buffer, signature: unknown): boolean {
  if (typeof signature !== 'string' || signature.length > 200) return false
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ed25519' && verify(null, data, key, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

/** A public key the brain will accept: Ed25519 SPKI, base64. */
export function isSitePublicKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 200) return false
  try {
    return createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519'
  } catch {
    return false
  }
}

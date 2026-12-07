import { SITE_NAME } from '@daemon/contract'
import { z } from 'zod'

/**
 * The link's control messages. They travel as control frames on stream 0 of the mux.
 * The site speaks first only after the hub's challenge; nothing but `auth` is read before the
 * signature is checked, and no stream is accepted before the hello.
 */

/** Both sides must speak the same version; a mismatch refuses the link and names both. */
export const LINK_VERSION = 1

/** Every target either side may open. The hub refuses anything else from a site. */
export const SITE_TARGETS = ['broker', 'baton', 'proxy'] as const
export const BRAIN_TARGETS = ['hands', 'chrome'] as const

export const AuthSchema = z.object({
  type: z.literal('auth'),
  deployment: z.string().min(1).max(80),
  publicKey: z.string().min(40).max(200),
  epochSeen: z.number().int().positive(),
  signature: z.string().min(40).max(200),
}).strict()

const LOOPBACK_URL = z.string().regex(/^http:\/\/127\.0\.0\.1:\d{2,5}$/)

export const OfferedFolderSchema = z.object({
  name: z.string().regex(SITE_NAME),
  path: z.string().min(3).max(500),
  access: z.enum(['read', 'write']),
}).strict()
export type OfferedFolder = z.infer<typeof OfferedFolderSchema>

export const HelloSchema = z.object({
  type: z.literal('hello'),
  contract: z.number().int(),
  installId: z.string().min(1).max(80),
  platform: z.enum(['win32', 'linux', 'darwin']),
  handsRoot: z.string().min(3).max(500),
  /** The site link's loopback forwarders: a child there reaches the brain's broker, baton RPC and proxy through them. */
  forwarders: z.object({ broker: LOOPBACK_URL, baton: LOOPBACK_URL, proxy: LOOPBACK_URL }).strict(),
  folders: z.array(OfferedFolderSchema).max(50),
  libraryHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  audit: z.object({ installed: z.boolean(), ok: z.boolean(), detail: z.string().max(300) }).strict(),
  /** The site's wall clock, only to name a skew; nothing durable is stamped with it. */
  clockMs: z.number().int().nonnegative(),
}).strict()
export type Hello = z.infer<typeof HelloSchema>

export const ByeSchema = z.object({ type: z.literal('bye'), reason: z.enum(['sleeping', 'stopping', 'leaving']) }).strict()
export type ByeReason = z.infer<typeof ByeSchema>['reason']

/** A refusal's code tells the site whether to keep dialling fast (`version`) or slowly (`key`). */
export type RefusalCode = 'key' | 'signature' | 'deployment' | 'epoch' | 'version' | 'duplicate' | 'hello'

import { existsSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import { SITE_NAME } from './sites.ts'

/**
 * `<OS_HOME>/install.yaml`: the role of this install. Never in a backup and never
 * written by a restore, so the role stays with the machine when the state moves. Absent = `brain`,
 * so a local-only install needs nothing new.
 */

const FolderOfferSchema = z.object({
  path: z.string().min(3).max(500),
  /** `read`: copy mode only; `write`: direct mode allowed. */
  access: z.enum(['read', 'write']),
}).strict()

export type FolderOffer = z.infer<typeof FolderOfferSchema>

const SiteSectionSchema = z.object({
  name: z.string().regex(SITE_NAME),
  /** The brain's link address, `https://link.<name>` (or `http://127.0.0.1:<port>` in tests). */
  brain: z.string().url(),
  deployment: z.string().min(1),
  /** The highest brain epoch this site has accepted. */
  epochSeen: z.number().int().positive(),
  folders: z.record(z.string().regex(SITE_NAME), FolderOfferSchema).default({}),
}).strict()

const PortSchema = z.number().int().min(1024).max(65535)

const BrainSectionSchema = z.object({
  /** The link hub's loopback listener, `127.0.0.1:<port>`; absent = no listener. */
  link: z.string().regex(/^127\.0\.0\.1:\d{1,5}$/).optional(),
  /** Where machines reach that listener, `https://link.<name>`: pairing replies then carry the whole join command. */
  address: z.string().url().max(200).optional(),
  /** Fixed loopback ports for the proxy, the baton RPC and the broker; absent = ephemeral. */
  ports: z.object({ proxy: PortSchema, baton: PortSchema, broker: PortSchema }).strict().optional(),
}).strict()

export const InstallConfigSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('brain'), brain: BrainSectionSchema.default({}) }).strict(),
  z.object({ role: z.literal('site'), site: SiteSectionSchema }).strict(),
])

export type InstallConfig = z.output<typeof InstallConfigSchema>
export type SiteInstall = Extract<InstallConfig, { role: 'site' }>['site']

export const BRAIN_INSTALL: InstallConfig = { role: 'brain', brain: {} }

/** Reads `install.yaml`; a missing file is a brain with no link. A broken file throws: the role is never guessed. */
export function loadInstall(file: string): InstallConfig {
  if (!existsSync(file)) return BRAIN_INSTALL
  return InstallConfigSchema.parse(parse(readFileSync(file, 'utf8')) ?? { role: 'brain' })
}

/** The kernel's exit code when this install may not act as the brain (role `site`, or a sealed `os.db`). */
export const KERNEL_EXIT_NOT_BRAIN = 78

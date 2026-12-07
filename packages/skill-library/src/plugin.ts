import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { LibraryProvider } from './provider.ts'

/**
 * Registers the skill library on `ctx.skills`. In the host it reads
 * `<OS_HOME>/library`; in a hands-world child the relay passes `DAEMON_SKILL_LIBRARY` (the
 * published copy under the hands root), `DAEMON_TICKET_CLASS` and `DAEMON_SITE`.
 */

export const name = 'daemon-skill-library'
export const inject = ['skills']

interface SkillsContext {
  readonly skills: { registerProvider(create: (control: { signal: AbortSignal, invalidate(): void }) => LibraryProvider): () => void }
}

export function apply(ctx: unknown): void {
  const dir = process.env.DAEMON_SKILL_LIBRARY ?? join(resolvePaths().osHome, 'library')
  const taskClass = process.env.DAEMON_TICKET_CLASS ?? null
  const site = process.env.DAEMON_SITE ?? null
  ;(ctx as SkillsContext).skills.registerProvider(() => new LibraryProvider({ dir, taskClass, site }))
}

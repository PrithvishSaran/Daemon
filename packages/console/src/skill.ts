import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The `daemon` skill: what daemon is and every ability it has, in one file
 * (`skills/daemon/SKILL.md`), so the app's chat and the chat-platform Desk describe daemon the same way.
 * As a dsh skill provider it puts the skill in every session catalog of this host that has the skill
 * tool (the app's chat); the Desk reads the same text through `daemon_status` section `capabilities`.
 */

export const SELF_SKILL_PATH = join(import.meta.dirname, '..', 'skills', 'daemon', 'SKILL.md')
export const PROVIDER = 'daemon-self'
/** Ahead of project (100) and user skills: a repository's own `daemon` skill must not replace this one. */
export const RANK = 50

export interface SelfSkill {
  readonly name: string
  readonly description: string
  readonly body: string
}

/** Re-read on every call, so an edited file applies to the next load without a restart. */
export function readSelfSkill(path = SELF_SKILL_PATH): SelfSkill {
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!front) throw new Error(`${path} has no front matter`)
  const field = (key: string) => new RegExp(`^${key}: (.+)$`, 'm').exec(front[1]!)?.[1]?.trim()
  const name = field('name')
  const description = field('description')
  if (!name || !description) throw new Error(`${path} needs a name and a description`)
  return { name, description, body: text.slice(front[0].length).trim() }
}

interface Candidate {
  readonly name: string
  readonly description: string
  readonly invocation: { readonly modelInvocable: boolean, readonly userInvocable: boolean }
  readonly source: string
  readonly provider: string
  readonly rank: number
  readonly locator: unknown
  readonly path?: string
}

export class SelfSkillProvider {
  readonly name = PROVIDER

  async list(): Promise<Candidate[]> {
    const skill = readSelfSkill()
    return [{
      name: skill.name, description: skill.description, invocation: { modelInvocable: true, userInvocable: true },
      source: PROVIDER, provider: PROVIDER, rank: RANK, locator: skill.name, path: SELF_SKILL_PATH,
    }]
  }

  async get(candidate: Candidate): Promise<(Omit<Candidate, 'rank' | 'locator'> & { content: string }) | undefined> {
    const skill = readSelfSkill()
    if (candidate.locator !== skill.name) return undefined
    return { name: skill.name, description: skill.description, invocation: candidate.invocation, source: PROVIDER, provider: PROVIDER, path: SELF_SKILL_PATH, content: skill.body }
  }
}

export const name = 'daemon-self-skill'
export const inject = ['skills']

export function apply(ctx: unknown): void {
  ;(ctx as { skills: { registerProvider(create: () => SelfSkillProvider): () => void } }).skills.registerProvider(() => new SelfSkillProvider())
}

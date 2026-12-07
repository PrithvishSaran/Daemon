import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The office skills (`skills/<name>/SKILL.md`) as a dsh skill provider: `office`, the workflow, and
 * starter recipes for the common jobs. `{{OFFICE_PACKAGE}}` becomes this package's own package.json,
 * so the require the skill teaches finds the libraries wherever daemon is installed.
 */

export const SKILLS_DIR = join(import.meta.dirname, '..', 'skills')
export const SKILL_PATH = join(SKILLS_DIR, 'office', 'SKILL.md')
export const PACKAGE_JSON = join(import.meta.dirname, '..', 'package.json')
export const SKILL_NAMES = ['office', 'office-model-audit', 'office-data-cleanup', 'office-deck-review', 'office-doc-review'] as const
export const PROVIDER = 'daemon-office'
/** Ahead of project (100) and user skills, behind daemon's own (50). */
export const RANK = 60

export interface OfficeSkill { readonly name: string, readonly description: string, readonly body: string, readonly path: string }

export function readOfficeSkill(name = 'office'): OfficeSkill {
  if (!(SKILL_NAMES as readonly string[]).includes(name)) throw new Error(`no office skill "${name}" (skills: ${SKILL_NAMES.join(', ')})`)
  const path = join(SKILLS_DIR, name, 'SKILL.md')
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!front) throw new Error(`${path} has no front matter`)
  const field = (key: string) => new RegExp(`^${key}: (.+)$`, 'm').exec(front[1]!)?.[1]?.trim()
  const skillName = field('name')
  const description = field('description')
  if (!skillName || !description) throw new Error(`${path} needs a name and a description`)
  const body = text.slice(front[0].length).trim().replaceAll('{{OFFICE_PACKAGE}}', PACKAGE_JSON.replaceAll('\\', '/'))
  return { name: skillName, description, body, path }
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

export class OfficeSkillProvider {
  readonly name = PROVIDER

  async list(): Promise<Candidate[]> {
    return SKILL_NAMES.map((n) => {
      const skill = readOfficeSkill(n)
      return {
        name: skill.name, description: skill.description, invocation: { modelInvocable: true, userInvocable: true },
        source: PROVIDER, provider: PROVIDER, rank: RANK, locator: n, path: skill.path,
      }
    })
  }

  async get(candidate: Candidate): Promise<(Omit<Candidate, 'rank' | 'locator'> & { content: string }) | undefined> {
    if (typeof candidate.locator !== 'string' || !(SKILL_NAMES as readonly string[]).includes(candidate.locator)) return undefined
    const skill = readOfficeSkill(candidate.locator)
    return { name: skill.name, description: skill.description, invocation: candidate.invocation, source: PROVIDER, provider: PROVIDER, path: skill.path, content: skill.body }
  }
}

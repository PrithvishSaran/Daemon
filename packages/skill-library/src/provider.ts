import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { SkillScope } from '@daemon/contract'

/**
 * The skill library as a dsh `SkillProvider` (`docs/subsystems/skills.md`). It lists the
 * admitted skills whose scope matches the caller and loads their bodies, from a snapshot taken at
 * the first lookup of each session (the viewing agent's id when dsh passes one, else the process).
 * dsh republishes a changed catalog to live sessions at their next step, so the snapshot is what
 * keeps an admitted skill out of a session that was already running; a worker leg
 * is its own process, so its next leg sees it.
 */

/** dsh's provider shapes, as far as this package uses them. */
export interface SkillCandidate {
  readonly name: string
  readonly description: string
  readonly invocation: { readonly modelInvocable: boolean, readonly userInvocable: boolean }
  readonly source: string
  readonly provider: string
  readonly rank: number
  readonly locator: unknown
  readonly path?: string
}

export interface SkillDefinition extends Omit<SkillCandidate, 'rank' | 'locator'> {
  readonly content: string
}

export interface SkillLookupOptions {
  readonly cwd?: string | undefined
  readonly signal?: AbortSignal | undefined
  /**
   * dsh's registry passes providers the same borrowed object as its own read (`SkillViewOptions`),
   * whose `scope` is the viewing agent; its `id` is the session id. Absent when the caller has none.
   */
  readonly scope?: { readonly id?: unknown } | undefined
}

export const PROVIDER = 'daemon-library'
/** Below project skills (100, 200) and `custom` (300), above the user's own (400). */
export const RANK = 350

interface LibrarySkill {
  readonly description: string
  readonly body: string
  readonly scope: SkillScope
  readonly path: string
  /** An Evolve variant in staged rollout: served instead of `body` to `share` of sessions. */
  readonly variant?: { readonly variantId: string, readonly share: number, readonly body: string }
}

interface Snapshot {
  readonly skills: ReadonlyMap<string, LibrarySkill>
}

export interface LibraryContext {
  /** The library folder (`<OS_HOME>/library`, or the hands world's published copy). */
  readonly dir: string
  /** The Ticket class of this process, for `taskClasses` scopes; null on the host. */
  readonly taskClass: string | null
  /** The Ticket's site (`DAEMON_SITE`): its project name for `projects` scopes, since a worktree is always `work`. */
  readonly site?: string | null
}

export class LibraryProvider {
  readonly name = PROVIDER
  private readonly context: LibraryContext
  private readonly snapshots = new Map<string, Snapshot>()

  constructor(context: LibraryContext) {
    this.context = context
  }

  async list(options: SkillLookupOptions): Promise<SkillCandidate[]> {
    const snapshot = this.snapshot(options)
    const project = this.context.site ?? projectOf(options.cwd)
    return [...snapshot.skills].filter(([, s]) => matches(s.scope, project, this.context.taskClass)).map(([name, s]) => ({
      name, description: s.description, invocation: { modelInvocable: true, userInvocable: false }, source: PROVIDER, provider: PROVIDER, rank: RANK, locator: name, path: s.path,
    }))
  }

  async get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined> {
    const skill = this.snapshot(options).skills.get(String(candidate.locator))
    if (!skill) return undefined
    return { name: candidate.name, description: skill.description, invocation: candidate.invocation, source: PROVIDER, provider: PROVIDER, path: skill.path, content: skill.body }
  }

  private snapshot(options: SkillLookupOptions): Snapshot {
    const key = typeof options.scope?.id === 'string' ? options.scope.id : 'process'
    let snapshot = this.snapshots.get(key)
    if (!snapshot) {
      snapshot = forSession(readLibrary(this.context.dir), key === 'process' ? `process:${process.pid}` : key)
      this.snapshots.set(key, snapshot)
    }
    return snapshot
  }
}

/** Every active skill in the library folder: `<name>/SKILL.md` with its `meta.json`. */
export function readLibrary(dir: string): Snapshot {
  const skills = new Map<string, LibrarySkill>()
  if (!existsSync(dir)) return { skills }
  for (const name of readdirSync(dir)) {
    const path = join(dir, name, 'SKILL.md')
    const metaPath = join(dir, name, 'meta.json')
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !existsSync(path) || !existsSync(metaPath)) continue
    try {
      const text = readFileSync(path, 'utf8')
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { description: string, scope: SkillScope }
      const variantPath = join(dir, name, 'variant.json')
      const variant = existsSync(variantPath) ? JSON.parse(readFileSync(variantPath, 'utf8')) as LibrarySkill['variant'] : undefined
      skills.set(name, { description: meta.description, body: text.replace(/^---\n[\s\S]*?\n---\n\n?/, '').trim(), scope: meta.scope ?? {}, path, ...variant ? { variant } : {} })
    } catch {
      // A half-written skill is skipped until the next session; the kernel writes whole files.
    }
  }
  return { skills }
}

/**
 * The bodies one session sees: a skill in rollout serves its variant when the session's stable
 * draw (a hash of the session key and the variant) falls under the share, so a session keeps one
 * version for its whole life and the share holds across sessions.
 */
export function forSession(snapshot: Snapshot, key: string): Snapshot {
  const skills = new Map<string, LibrarySkill>()
  for (const [name, skill] of snapshot.skills) {
    const v = skill.variant
    const draw = v ? Number.parseInt(createHash('sha256').update(`${v.variantId}:${key}`).digest('hex').slice(0, 8), 16) / 0x1_0000_0000 : 1
    skills.set(name, v && draw < v.share ? { ...skill, body: v.body } : skill)
  }
  return { skills }
}

/** The folder name of the git root above `cwd` (a hands worktree is `work`), or of `cwd` itself. */
export function projectOf(cwd: string | undefined): string | null {
  if (!cwd) return null
  let dir = cwd
  for (;;) {
    if (existsSync(join(dir, '.git'))) return basename(dir)
    const up = dirname(dir)
    if (up === dir) return basename(cwd)
    dir = up
  }
}

export function matches(scope: SkillScope, project: string | null, taskClass: string | null): boolean {
  const glob = (p: string, v: string) => new RegExp(`^${p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(v)
  const projectOk = !scope.projects?.length || (project !== null && scope.projects.some(p => glob(p, project)))
  const classOk = !scope.taskClasses?.length || (taskClass !== null && (scope.taskClasses as readonly string[]).includes(taskClass))
  return projectOk && classOk
}

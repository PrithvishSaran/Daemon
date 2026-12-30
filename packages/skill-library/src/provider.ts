import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { matchesSkillScope, SkillScopeSchema, type SkillScope } from '@daemon/contract'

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
  // The harness uses the live agent object as the scope. Dead agents must not keep skill bodies alive.
  private readonly snapshots = new WeakMap<object, Promise<Snapshot>>()

  constructor(context: LibraryContext) {
    this.context = context
  }

  async list(options: SkillLookupOptions): Promise<SkillCandidate[]> {
    const snapshot = await this.snapshot(options)
    if (!snapshot.skills.size) return []
    const project = this.context.site ?? projectOf(options.cwd)
    return [...snapshot.skills].filter(([, s]) => matchesSkillScope(s.scope, project, this.context.taskClass, this.context.site)).map(([name, s]) => ({
      name, description: s.description, invocation: { modelInvocable: true, userInvocable: false }, source: PROVIDER, provider: PROVIDER, rank: RANK, locator: name, path: s.path,
    }))
  }

  async get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined> {
    const skill = (await this.snapshot(options)).skills.get(String(candidate.locator))
    if (!skill || !matchesSkillScope(skill.scope, this.context.site ?? projectOf(options.cwd), this.context.taskClass, this.context.site)) return undefined
    return { name: candidate.name, description: skill.description, invocation: candidate.invocation, source: PROVIDER, provider: PROVIDER, path: skill.path, content: skill.body }
  }

  private snapshot(options: SkillLookupOptions): Promise<Snapshot> {
    const key = options.scope ?? this
    let snapshot = this.snapshots.get(key)
    if (!snapshot) {
      const id = typeof options.scope?.id === 'string' ? options.scope.id : `process:${process.pid}`
      snapshot = readLibrary(this.context.dir).then(library => forSession(library, id))
      void snapshot.catch(() => this.snapshots.delete(key))
      this.snapshots.set(key, snapshot)
    }
    return snapshot
  }
}

/** Every active skill in the library folder: `<name>/SKILL.md` with its `meta.json`. */
export async function readLibrary(dir: string): Promise<Snapshot> {
  const skills = new Map<string, LibrarySkill>()
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  // Bound file operations even when many agents start together. Keep catalog order deterministic.
  const entries = names.filter(name => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
  for (let i = 0; i < entries.length; i += 8) {
    const batch = entries.slice(i, i + 8)
    const loaded = await Promise.all(batch.map(name => readSkill(join(dir, name))))
    loaded.forEach((skill, index) => { if (skill) skills.set(batch[index]!, skill) })
  }
  return { skills }
}

async function readSkill(dir: string): Promise<LibrarySkill | undefined> {
  try {
    const path = join(dir, 'SKILL.md')
    const [text, metaText, variantText] = await Promise.all([
      readFile(path, 'utf8'),
      readFile(join(dir, 'meta.json'), 'utf8'),
      readFile(join(dir, 'variant.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      }),
    ])
    const meta = JSON.parse(metaText) as { description: string, scope?: SkillScope }
    if (typeof meta.description !== 'string' || !meta.description.trim()) return undefined
    const scope = SkillScopeSchema.parse(meta.scope ?? {})
    const variant = variantText ? JSON.parse(variantText) as LibrarySkill['variant'] : undefined
    const body = text.replaceAll('\r\n', '\n').replace(/^---\n[\s\S]*?\n---\n\n?/, '').trim()
    if (!body) return undefined
    if (variant && (typeof variant.variantId !== 'string' || !Number.isFinite(variant.share) ||
        variant.share < 0 || variant.share > 1 || typeof variant.body !== 'string' || !variant.body.trim())) {
      return { description: meta.description, body, scope, path }
    }
    return { description: meta.description, body, scope, path, variant }
  } catch {
    // A missing or partially published entry should not hide other skills.
    return undefined
  }
}

/**
 * The bodies one session sees: a skill in rollout serves its variant when the session's stable
 * draw (a hash of the session key and the variant) falls under the share, so a session keeps one
 * version for its whole life and the share holds across sessions.
 */
export function forSession(snapshot: Snapshot, key: string): Snapshot {
  if (!snapshot.skills.size) return snapshot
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

export { matchesSkillScope as matches }

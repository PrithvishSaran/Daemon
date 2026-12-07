import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SkillScope } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'

export type EntryKind = 'admit' | 'narrow' | 'reject' | 'demote' | 'archive' | 'rollback' | 'pin' | 'lock'

/**
 * The skill library: `<OS_HOME>/library/<name>/SKILL.md` plus `meta.json`, a git
 * repository so every state is recoverable, indexed by `skills` with every change in `learn_entries`
 * (its lineage: the entries it was built on, and the body after it). Only the kernel writes it.
 */
export class Library {
  readonly dir: string
  /** The published copy hands-world workers read: active skills only, no history. */
  private readonly publishDir: string | null
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date

  constructor(deps: { dir: string, publishDir?: string, db: DatabaseSync, ledger: Ledger, now: () => Date }) {
    this.dir = deps.dir
    this.publishDir = deps.publishDir ?? null
    this.db = deps.db
    this.ledger = deps.ledger
    this.now = deps.now
  }

  body(name: string): string | null {
    const path = join(this.dir, name, 'SKILL.md')
    return existsSync(path) ? stripFrontmatter(readFileSync(path, 'utf8')) : null
  }

  /**
   * Writes a skill's new state and records the change; `parents` are the entries it builds on (the
   * skill's latest live entry). Returns the entry id.
   */
  write(input: { kind: EntryKind, name: string, description: string, scope: SkillScope, body: string | null, candidateId: string | null, evidence: unknown, status?: 'active' | 'archived' }): string {
    return transaction(this.db, () => {
      const at = this.now().toISOString()
      const parent = this.latestEntry(input.name)
      const existing = this.db.prepare('SELECT revision FROM skills WHERE name = ?').get(input.name)
      const revision = existing ? Number(existing.revision) + 1 : 1
      const status = input.status ?? 'active'
      if (existing) {
        this.db.prepare('UPDATE skills SET description = ?, scope = ?, status = ?, revision = ?, updated_at = ? WHERE name = ?')
          .run(input.description, JSON.stringify(input.scope), status, revision, at, input.name)
      } else {
        this.db.prepare('INSERT INTO skills (name, description, scope, status, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(input.name, input.description, JSON.stringify(input.scope), status, revision, at, at)
      }
      const entryId = uuidv7(this.now().getTime())
      this.db.prepare('INSERT INTO learn_entries (entry_id, kind, skill, candidate_id, parents, evidence, body, meta, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(entryId, input.kind, input.name, input.candidateId, JSON.stringify(parent ? [parent] : []), JSON.stringify(input.evidence ?? {}), input.body,
          JSON.stringify({ description: input.description, scope: input.scope, status, revision }), at)
      this.files(input.name, status === 'active' ? input.body : null, { description: input.description, scope: input.scope, revision, entryId })
      this.commit(`${input.kind} ${input.name} (revision ${revision}, entry ${entryId})`)
      this.ledger.append({ kind: `learn.${input.kind}`, actor: 'learner', subject: input.name, data: { entryId, revision, candidate: input.candidateId } })
      return entryId
    })
  }

  /**
   * Rolls back entry `entryId` and every later entry whose parents reach it: a
   * refinement built on a bad skill goes with it. Each affected skill returns to the state of its
   * newest entry outside the rolled-back set, or leaves the library if there is none. Returns the
   * rollback entry's id and the entries it undid.
   */
  rollback(entryId: string, reason: string): { entryId: string, undone: string[] } {
    return transaction(this.db, () => {
      const root = this.db.prepare('SELECT entry_id, skill FROM learn_entries WHERE entry_id = ? AND rolled_back_by IS NULL').get(entryId)
      if (!root) throw new Error(`no live entry ${entryId}`)
      const live = this.db.prepare("SELECT entry_id, skill, parents FROM learn_entries WHERE rolled_back_by IS NULL AND kind != 'rollback' ORDER BY rowid").all()
      const undone = new Set([entryId])
      for (let grew = true; grew;) {
        grew = false
        for (const e of live) {
          if (undone.has(String(e.entry_id)) || !(JSON.parse(String(e.parents)) as string[]).some(p => undone.has(p))) continue
          undone.add(String(e.entry_id))
          grew = true
        }
      }
      const at = this.now().toISOString()
      const rollbackId = uuidv7(this.now().getTime())
      this.db.prepare("INSERT INTO learn_entries (entry_id, kind, skill, parents, evidence, at) VALUES (?, 'rollback', ?, ?, ?, ?)")
        .run(rollbackId, String(root.skill), JSON.stringify([entryId]), JSON.stringify({ reason, undone: [...undone] }), at)
      const mark = this.db.prepare('UPDATE learn_entries SET rolled_back_by = ? WHERE entry_id = ?')
      for (const id of undone) mark.run(rollbackId, id)
      for (const skill of new Set(live.filter(e => undone.has(String(e.entry_id))).map(e => String(e.skill)))) {
        const keep = this.db.prepare("SELECT body, meta, entry_id FROM learn_entries WHERE skill = ? AND rolled_back_by IS NULL AND kind != 'rollback' ORDER BY rowid DESC LIMIT 1").get(skill)
        const meta = keep?.meta ? JSON.parse(String(keep.meta)) as { description: string, scope: SkillScope, status: 'active' | 'archived', revision: number } : null
        if (!keep || meta === null || meta.status !== 'active' || keep.body === null) {
          this.db.prepare("UPDATE skills SET status = 'archived', updated_at = ? WHERE name = ?").run(at, skill)
          this.files(skill, null, { description: '', scope: {}, revision: 0, entryId: rollbackId })
        } else {
          this.db.prepare("UPDATE skills SET description = ?, scope = ?, status = 'active', updated_at = ? WHERE name = ?").run(meta.description, JSON.stringify(meta.scope), at, skill)
          this.files(skill, String(keep.body), { description: meta.description, scope: meta.scope, revision: meta.revision, entryId: String(keep.entry_id) })
        }
      }
      this.commit(`rollback ${entryId} (${undone.size} entries, rollback ${rollbackId})`)
      this.ledger.append({ kind: 'learn.rollback', actor: 'learner', subject: String(root.skill), data: { entryId, undone: [...undone], reason } })
      return { entryId: rollbackId, undone: [...undone] }
    })
  }

  /** The skill's newest entry not rolled back, or null. */
  latestEntry(name: string): string | null {
    const row = this.db.prepare("SELECT entry_id FROM learn_entries WHERE skill = ? AND rolled_back_by IS NULL AND kind != 'rollback' ORDER BY rowid DESC LIMIT 1").get(name)
    return row ? String(row.entry_id) : null
  }

  /** Writes or removes the skill's files; an archived skill keeps only its history in git. */
  files(name: string, body: string | null, meta: { description: string, scope: SkillScope, revision: number, entryId: string }): void {
    for (const root of [this.dir, ...this.publishDir ? [this.publishDir] : []]) {
      const dir = join(root, name)
      if (body === null) {
        rmSync(dir, { recursive: true, force: true })
        continue
      }
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(meta.description)}\n---\n\n${body.trim()}\n`)
      writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
    }
  }

  /**
   * An Evolve variant in staged rollout: `variant.json` beside the skill tells the
   * provider to serve `body` to `share` of new sessions; null removes it. Not committed: the
   * library's history holds only admitted states, and the rollout table holds this one.
   */
  serveVariant(name: string, variant: { variantId: string, share: number, body: string } | null): void {
    for (const root of [this.dir, ...this.publishDir ? [this.publishDir] : []]) {
      const path = join(root, name, 'variant.json')
      if (variant === null) rmSync(path, { force: true })
      else if (existsSync(join(root, name, 'SKILL.md'))) writeFileSync(path, `${JSON.stringify(variant, null, 2)}\n`)
    }
  }

  private commit(message: string): void {
    const git = (args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=daemon learner', '-c', 'user.email=learner@daemon.local', ...args], { cwd: this.dir, stdio: 'pipe', windowsHide: true })
    mkdirSync(this.dir, { recursive: true })
    if (!existsSync(join(this.dir, '.git'))) git(['init', '--quiet'])
    git(['add', '--all', '--', '.', ':(exclude)*/variant.json'])
    git(['commit', '--quiet', '--allow-empty', '-m', message])
  }
}

function stripFrontmatter(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n\n?/, '').trim()
}

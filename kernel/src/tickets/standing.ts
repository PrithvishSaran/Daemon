import type { DatabaseSync } from 'node:sqlite'
import { PolicySchema } from '@daemon/contract'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'

/**
 * Standing answers: the kernel counts identical answers to an exactly keyed
 * question and, after `standing.offerAfter` of them, offers "Always". The press stores the answer
 * as a Policy revision by `owner-button`; from then on code answers that question itself. Only the
 * folder mode per site is eligible in this version.
 */

export type FolderMode = 'direct' | 'copy'

export class StandingAnswers {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.now = deps.now
  }

  folderMode(site: string): FolderMode | null {
    return this.policy.current().policy.sites.list[site]?.folderMode ?? null
  }

  /** The answer to offer as "Always": the last `offerAfter` answers for this key were all it. */
  offer(site: string): FolderMode | null {
    const n = this.policy.current().policy.standing.offerAfter
    const last = this.db.prepare("SELECT answer FROM decision_log WHERE class = 'folder-mode' AND key = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(site, n).map(r => String(r.answer))
    return last.length === n && last.every(a => a === last[0]) ? last[0] as FolderMode : null
  }

  record(site: string, answer: FolderMode, questionId: string | null): void {
    this.db.prepare("INSERT INTO decision_log (decision_id, class, key, answer, question_id, at) VALUES (?, 'folder-mode', ?, ?, ?, ?)")
      .run(uuidv7(this.now().getTime()), site, answer, questionId, this.now().toISOString())
  }

  used(site: string, ticketId: string): void {
    this.ledger.append({ kind: 'standing.used', actor: 'kernel', subject: ticketId, data: { class: 'folder-mode', key: site } })
  }

  /** The owner pressed "Always": a Policy revision by `owner-button`. */
  store(site: string, mode: FolderMode, actor: string): void {
    this.setFolderMode(site, mode, `standing answer: folder mode ${mode} for ${site}`)
    this.ledger.append({ kind: 'standing.stored', actor, subject: site, data: { class: 'folder-mode', answer: mode } })
  }

  /** `/standing`. */
  list(): string {
    const rows = this.entries()
    if (rows.length === 0) return 'No standing answers. After three identical answers to the same question, I offer "Always".'
    return ['Standing answers (/standing remove N):', ...rows.map((r, i) => `${i + 1}. ${r.site}: work ${r.mode === 'direct' ? 'in the folder directly' : 'on a copy'}`)].join('\n')
  }

  /** `/standing remove N`: the question comes back (another revision). */
  remove(index: number): string {
    const row = this.entries()[index - 1]
    if (row === undefined) return `No standing answer ${index}. /standing lists them.`
    this.setFolderMode(row.site, null, `standing answer removed for ${row.site}`)
    this.ledger.append({ kind: 'standing.removed', actor: 'owner', subject: row.site })
    return `Removed: I will ask about ${row.site} again.`
  }

  private entries(): Array<{ site: string, mode: FolderMode }> {
    return Object.entries(this.policy.current().policy.sites.list)
      .flatMap(([site, entry]) => (entry.folderMode ? [{ site, mode: entry.folderMode }] : []))
      .sort((a, b) => a.site.localeCompare(b.site))
  }

  private setFolderMode(site: string, mode: FolderMode | null, reason: string): void {
    const current = this.policy.current().policy
    const { folderMode: _old, ...rest } = current.sites.list[site] ?? {}
    const entry = mode === null ? rest : { ...rest, folderMode: mode }
    const list = { ...current.sites.list, [site]: entry }
    this.policy.propose(PolicySchema.parse({ ...current, sites: { ...current.sites, list } }), 'owner-button', reason)
  }
}

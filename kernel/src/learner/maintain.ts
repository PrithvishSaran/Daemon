import type { DatabaseSync } from 'node:sqlite'
import type { SkillScope } from '@daemon/contract'
import type { PolicyStore } from '../policy/store.ts'
import type { Library } from './library.ts'

/**
 * Library maintenance: counters from live use, demotion of skills whose loads
 * go with failure, archiving of skills nobody loaded for `archiveDays`, and the owner's pin and lock.
 * A load is helpful when its Ticket was delivered and harmful when the Ticket was stopped or revoked,
 * or a check of it failed after the load. Pinned skills are never demoted or archived; archiving keeps history.
 */
export class Maintenance {
  private readonly db: DatabaseSync
  private readonly policy: PolicyStore
  private readonly library: Library
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, policy: PolicyStore, library: Library, now: () => Date }) {
    this.db = deps.db
    this.policy = deps.policy
    this.library = deps.library
    this.now = deps.now
  }

  /** Recount, then demote and archive; returns what changed. */
  run(): { demoted: string[], archived: string[] } {
    const { archiveDays } = this.policy.current().policy.learner
    const cutoff = new Date(this.now().getTime() - archiveDays * 86_400_000).toISOString()
    const demoted: string[] = []
    const archived: string[] = []
    for (const skill of this.db.prepare("SELECT name, description, scope, pinned, created_at FROM skills WHERE status = 'active'").all()) {
      const name = String(skill.name)
      const { helpful, harmful, lastLoad } = this.counts(name)
      this.db.prepare('UPDATE skills SET helpful = ?, harmful = ? WHERE name = ?').run(helpful, harmful, name)
      if (skill.pinned === 1) continue
      const scope = JSON.parse(String(skill.scope)) as SkillScope
      if (harmful >= 3 && harmful > helpful) {
        this.library.write({ kind: 'demote', name, description: String(skill.description), scope, body: null, candidateId: null, evidence: { helpful, harmful }, status: 'archived' })
        demoted.push(name)
      } else if ((lastLoad ?? String(skill.created_at)) < cutoff) {
        this.library.write({ kind: 'archive', name, description: String(skill.description), scope, body: null, candidateId: null, evidence: { lastLoad }, status: 'archived' })
        archived.push(name)
      }
    }
    return { demoted, archived }
  }

  /** `/skill pin|unpin|lock|unlock NAME`; returns the reply. */
  flag(name: string, action: 'pin' | 'unpin' | 'lock' | 'unlock'): string {
    const skill = this.db.prepare('SELECT description, scope, status FROM skills WHERE name = ?').get(name)
    if (!skill) return `No skill ${name}. Send /skills to list them.`
    const field = action.endsWith('pin') ? 'pinned' : 'locked'
    const value = action.startsWith('un') ? 0 : 1
    this.db.prepare(`UPDATE skills SET ${field} = ? WHERE name = ?`).run(value, name)
    this.library.write({
      kind: field === 'pinned' ? 'pin' : 'lock', name, description: String(skill.description), scope: JSON.parse(String(skill.scope)) as SkillScope,
      body: skill.status === 'active' ? this.library.body(name) : null, candidateId: null, evidence: { [field]: value === 1 }, status: skill.status as 'active' | 'archived',
    })
    return { pin: `${name} is pinned: never demoted or archived.`, unpin: `${name} is no longer pinned.`, lock: `${name} is locked: the learner never edits it.`, unlock: `${name} is unlocked.` }[action]
  }

  /** `/skill rollback NAME`: undoes the skill's latest change and everything built on it. */
  rollback(name: string): string {
    const latest = this.library.latestEntry(name)
    if (latest === null) return `No change to ${name} to roll back.`
    const { undone } = this.library.rollback(latest, 'owner: /skill rollback')
    const status = this.db.prepare('SELECT status, revision FROM skills WHERE name = ?').get(name)
    return `Rolled back ${undone.length} change(s) to ${name}; it is now ${status?.status === 'active' ? 'back to its previous version' : 'out of the library'}.`
  }

  /** `/skills`. */
  list(): string {
    const rows = this.db.prepare('SELECT name, status, pinned, locked, revision, helpful, harmful FROM skills ORDER BY status, name').all()
    if (rows.length === 0) return 'The skill library is empty: nothing has been admitted yet.'
    return ['Skills:', ...rows.map(r => `- ${String(r.name)} (${String(r.status)}, revision ${String(r.revision)}; ${String(r.helpful)} helpful, ${String(r.harmful)} harmful${r.pinned === 1 ? ', pinned' : ''}${r.locked === 1 ? ', locked' : ''})`)].join('\n')
  }

  private counts(name: string): { helpful: number, harmful: number, lastLoad: string | null } {
    const loads = this.db.prepare('SELECT ticket_id, at FROM skill_loads WHERE skill = ? ORDER BY at').all(name)
    let helpful = 0
    let harmful = 0
    for (const load of loads) {
      if (load.ticket_id === null) continue
      const ticketId = String(load.ticket_id)
      const failedCheck = this.db.prepare("SELECT 1 FROM checks WHERE ticket_id = ? AND result = 'fail' AND opened_at >= ?").get(ticketId, String(load.at))
      const delivered = this.db.prepare("SELECT 1 FROM ticket_events WHERE ticket_id = ? AND kind = 'delivered'").get(ticketId)
      const failed = this.db.prepare("SELECT 1 FROM ticket_events WHERE ticket_id = ? AND kind IN ('stop', 'revoked')").get(ticketId)
      if (failedCheck || failed) harmful++
      else if (delivered) helpful++
    }
    return { helpful, harmful, lastLoad: loads.length > 0 ? String(loads.at(-1)!.at) : null }
  }
}

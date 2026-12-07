import type { DatabaseSync } from 'node:sqlite'
import type { LearnerPolicy, SkillScope } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'

/**
 * House rules: one short rule the owner approved in its exact wording, pushed into the
 * brief of every session it applies to, and on probation (GL) until code has seen it hold up. A
 * rule's text changes only by another owner press; every change is a `rule_events` row with the
 * text after it, so a rollback restores the text before.
 */

export type Surface = 'work' | 'chat'
export type RuleStatus = 'trial' | 'active' | 'suspended' | 'archived'

export interface HouseRule {
  readonly ruleId: string
  readonly name: string
  readonly text: string
  readonly surface: Surface
  readonly scope: SkillScope
  readonly status: RuleStatus
  readonly updatedAt: string
}

const DAY_MS = 86_400_000
/** An active rule is suspended like a library skill is demoted: three harm marks outnumbering the good ones. */
const ACTIVE_HARMS = 3

export class HouseRules {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: () => LearnerPolicy['short']
  private readonly now: () => Date
  private readonly digest: (text: string, key: string) => void

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date, digest: (text: string, key: string) => void }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = () => deps.policy.current().policy.learner.short
    this.now = deps.now
    this.digest = deps.digest
  }

  byName(name: string): HouseRule | null {
    const row = this.db.prepare('SELECT * FROM house_rules WHERE name = ?').get(name)
    return row === undefined ? null : toRule(row)
  }

  list(statuses: readonly RuleStatus[] = ['trial', 'active', 'suspended']): HouseRule[] {
    return this.db.prepare(`SELECT * FROM house_rules WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY updated_at DESC`).all(...statuses).map(toRule)
  }

  trialCount(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM house_rules WHERE status = 'trial'").get()!.n)
  }

  /** Rules a session is shown: live, on this surface, in scope; the most specific first, then the most recently confirmed. */
  inScope(surface: Surface, sites: readonly string[], taskClass: string | null): HouseRule[] {
    return this.list(['trial', 'active'])
      .filter(r => r.surface === surface)
      .filter(r => r.scope.sites === undefined || sites.some(site => r.scope.sites!.includes(site)))
      .filter(r => r.scope.taskClasses === undefined || (taskClass !== null && (r.scope.taskClasses as string[]).includes(taskClass)))
      .sort((a, b) => specificity(b) - specificity(a) || b.updatedAt.localeCompare(a.updatedAt))
  }

  /** A new rule on trial, named from its first words. */
  create(input: { text: string, surface: Surface, scope: SkillScope, source: 'teach' | 'card' | 'pinned', cardId: string | null }): HouseRule {
    return transaction(this.db, () => {
      const at = this.now().toISOString()
      const ruleId = uuidv7(this.now().getTime())
      const name = this.freeName(input.text)
      this.db.prepare("INSERT INTO house_rules (rule_id, name, text, surface, scope, status, source, card_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'trial', ?, ?, ?, ?)")
        .run(ruleId, name, input.text, input.surface, JSON.stringify(input.scope), input.source, input.cardId, at, at)
      this.event(ruleId, 'kept', input.text, 'trial', input.source)
      this.ledger.append({ kind: 'learn.rule-kept', actor: 'owner', subject: name, data: { surface: input.surface, scope: input.scope, source: input.source } })
      return this.byName(name)!
    })
  }

  /** "Replaces": the owner's Keep on a close lesson refines that rule; it goes back on trial. */
  refine(name: string, text: string, cardId: string): HouseRule {
    const rule = this.byName(name)
    if (rule === null) throw new Error(`no rule ${name}`)
    transaction(this.db, () => {
      this.setStatus(rule.ruleId, 'trial', text)
      this.db.prepare('UPDATE house_rules SET card_id = ? WHERE rule_id = ?').run(cardId, rule.ruleId)
      this.db.prepare('DELETE FROM rule_marks WHERE rule_id = ?').run(rule.ruleId)
      this.event(rule.ruleId, 'refined', text, 'trial', cardId)
    })
    return this.byName(name)!
  }

  /** `/skill restore NAME`: a suspended rule goes back on trial with fresh probation. */
  restore(name: string): string | null {
    const rule = this.byName(name)
    if (rule === null) return null
    if (rule.status !== 'suspended') return `${name} is ${rule.status}, not suspended.`
    transaction(this.db, () => {
      this.setStatus(rule.ruleId, 'trial', rule.text)
      this.db.prepare('DELETE FROM rule_marks WHERE rule_id = ?').run(rule.ruleId)
      this.event(rule.ruleId, 'restored', rule.text, 'trial', 'owner')
    })
    return `${name} is back on trial. In use from the next task.`
  }

  /** `/skill rollback NAME`: undoes the rule's latest change; a rule with no earlier text leaves the briefs. */
  rollback(name: string): string | null {
    const rule = this.byName(name)
    if (rule === null) return null
    const previous = this.db.prepare("SELECT text FROM rule_events WHERE rule_id = ? AND kind IN ('kept', 'refined') ORDER BY at DESC, rowid DESC LIMIT 1 OFFSET 1").get(rule.ruleId)
    transaction(this.db, () => {
      if (previous === undefined) this.setStatus(rule.ruleId, 'archived', rule.text)
      else this.setStatus(rule.ruleId, 'trial', String(previous.text))
      this.event(rule.ruleId, 'rolled-back', previous === undefined ? rule.text : String(previous.text), previous === undefined ? 'archived' : 'trial', 'owner')
    })
    this.ledger.append({ kind: 'learn.rule-rollback', actor: 'owner', subject: name })
    return previous === undefined ? `Rolled back ${name}: it is no longer used.` : `Rolled back ${name} to its previous wording, on trial again.`
  }

  /** Probation evidence: one mark per rule and Ticket or burst; a harm replaces an earlier good mark. */
  mark(ruleIds: readonly string[], refKind: 'ticket' | 'burst', ref: string, mark: 'good' | 'harm'): void {
    const at = this.now().toISOString()
    for (const ruleId of ruleIds) {
      if (mark === 'harm') {
        this.db.prepare("INSERT INTO rule_marks (rule_id, ref_kind, ref, mark, at) VALUES (?, ?, ?, 'harm', ?) ON CONFLICT DO UPDATE SET mark = 'harm', at = excluded.at").run(ruleId, refKind, ref, at)
      } else {
        this.db.prepare("INSERT INTO rule_marks (rule_id, ref_kind, ref, mark, at) VALUES (?, ?, ?, 'good', ?) ON CONFLICT DO NOTHING").run(ruleId, refKind, ref, at)
      }
    }
  }

  /**
   * GL by code: marks from what happened after each exposure, then promote, suspend
   * or expire. A good exposure waits out `correctionHours`, so a late correction still counts.
   */
  tick(): void {
    const short = this.policy()
    const now = this.now().getTime()
    const settled = new Date(now - short.correctionHours * 3_600_000).toISOString()
    this.markWork(settled)
    this.markChat(settled)
    for (const rule of this.list(['trial', 'active'])) {
      const marks = this.db.prepare('SELECT mark, ref FROM rule_marks WHERE rule_id = ? ORDER BY at').all(rule.ruleId)
      const good = marks.filter(m => m.mark === 'good').length
      const harm = marks.filter(m => m.mark === 'harm')
      if (rule.status === 'trial') {
        if ((harm.length >= 1 && good === 0) || harm.length >= 2) this.suspend(rule, String(harm.at(-1)!.ref))
        else if (good >= short.trialExposures && harm.length === 0) this.promote(rule, good)
        else if (marks.length === 0 && !this.exposed(rule) && now - Date.parse(rule.updatedAt) >= short.trialDays * DAY_MS) this.expire(rule)
      } else if (harm.length >= ACTIVE_HARMS && harm.length > good) {
        this.suspend(rule, String(harm.at(-1)!.ref))
      }
    }
  }

  /** Worker legs: the Ticket was stopped, parked on a loop, revoked, failed a check or got a thumbs-down; or it was delivered clean. */
  private markWork(settled: string): void {
    const shown = this.db.prepare(`
      SELECT DISTINCT r.value AS rule_id, b.ticket_id, MIN(b.created_at) AS at FROM leg_briefs b, json_each(b.rule_ids) r
      WHERE b.role = 'worker' AND r.value IN (SELECT rule_id FROM house_rules WHERE status IN ('trial', 'active'))
      GROUP BY r.value, b.ticket_id
    `).all()
    for (const row of shown) {
      const [ruleId, ticketId, at] = [String(row.rule_id), String(row.ticket_id), String(row.at)]
      const harmed = this.db.prepare(`
        SELECT 1 FROM ticket_events WHERE ticket_id = :t AND at >= :at AND (kind IN ('stop', 'revoked') OR (kind = 'park' AND (reason LIKE '%check-loop%' OR reason LIKE '%fail%')))
        UNION ALL SELECT 1 FROM feedback WHERE ticket_id = :t AND value = 'down' AND at >= :at
      `).get({ t: ticketId, at })
      if (harmed) {
        this.mark([ruleId], 'ticket', ticketId, 'harm')
        continue
      }
      const delivered = this.db.prepare("SELECT at FROM ticket_events WHERE ticket_id = ? AND kind = 'delivered' ORDER BY seq DESC LIMIT 1").get(ticketId)
      const failedCheck = this.db.prepare("SELECT 1 FROM checks WHERE ticket_id = ? AND result = 'fail' AND opened_at >= ?").get(ticketId, at)
      if (delivered && String(delivered.at) <= settled && !failedCheck) this.mark([ruleId], 'ticket', ticketId, 'good')
    }
  }

  /** The owner's Desk: a correction or thumbs-down in that burst is a harm; a burst that settled without one is good. */
  private markChat(settled: string): void {
    const shown = this.db.prepare(`
      SELECT r.value AS rule_id, d.session_id, d.at FROM desk_briefs d, json_each(d.rule_ids) r
      WHERE r.value IN (SELECT rule_id FROM house_rules WHERE status IN ('trial', 'active'))
    `).all()
    for (const row of shown) {
      const [ruleId, burst, at] = [String(row.rule_id), String(row.session_id), String(row.at)]
      const harmed = this.db.prepare(`
        SELECT 1 FROM capture_queue WHERE kind = 'desk' AND ref = :b AND trigger = 'correction'
        UNION ALL SELECT 1 FROM feedback WHERE burst = :b AND value = 'down'
      `).get({ b: burst })
      if (harmed) this.mark([ruleId], 'burst', burst, 'harm')
      else if (at <= settled) this.mark([ruleId], 'burst', burst, 'good')
    }
  }

  private exposed(rule: HouseRule): boolean {
    return this.db.prepare(`
      SELECT 1 FROM leg_briefs b, json_each(b.rule_ids) r WHERE r.value = :id
      UNION ALL SELECT 1 FROM desk_briefs d, json_each(d.rule_ids) r WHERE r.value = :id LIMIT 1
    `).get({ id: rule.ruleId }) !== undefined
  }

  private promote(rule: HouseRule, good: number): void {
    transaction(this.db, () => {
      this.setStatus(rule.ruleId, 'active', rule.text)
      this.event(rule.ruleId, 'promoted', rule.text, 'active', `${good} good exposures`)
    })
    this.ledger.append({ kind: 'learn.promote', actor: 'learner', subject: rule.name, data: { good } })
    this.digest(`Rule ${rule.name} held up in ${good} uses with no harm; it is no longer on trial.`, `rule-promoted:${rule.ruleId}`)
  }

  private suspend(rule: HouseRule, ref: string): void {
    transaction(this.db, () => {
      this.setStatus(rule.ruleId, 'suspended', rule.text)
      this.event(rule.ruleId, 'suspended', rule.text, 'suspended', ref)
    })
    this.ledger.append({ kind: 'learn.rule-suspended', actor: 'learner', subject: rule.name, data: { ref } })
    const title = this.db.prepare('SELECT title FROM tickets WHERE ticket_id = ?').get(ref)
    const where = title ? `"${String(title.title)}" went wrong` : 'a conversation was corrected'
    this.digest(`Rule ${rule.name} was in use when ${where}; it is off. /skill restore ${rule.name} brings it back.`, `rule-suspended:${rule.ruleId}:${ref}`)
  }

  private expire(rule: HouseRule): void {
    transaction(this.db, () => {
      this.setStatus(rule.ruleId, 'archived', rule.text)
      this.event(rule.ruleId, 'expired', rule.text, 'archived', 'no exposure')
    })
    this.ledger.append({ kind: 'learn.rule-expired', actor: 'learner', subject: rule.name })
  }

  private setStatus(ruleId: string, status: RuleStatus, text: string): void {
    this.db.prepare('UPDATE house_rules SET status = ?, text = ?, updated_at = ? WHERE rule_id = ?').run(status, text, this.now().toISOString(), ruleId)
  }

  private event(ruleId: string, kind: string, text: string, status: RuleStatus, detail: string | null): void {
    this.db.prepare('INSERT INTO rule_events (event_id, rule_id, kind, text, status, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(uuidv7(this.now().getTime()), ruleId, kind, text, status, detail, this.now().toISOString())
  }

  private freeName(text: string): string {
    const stem = (text.toLowerCase().match(/[a-z0-9]+/g) ?? ['rule']).slice(0, 5).join('-').slice(0, 48) || 'rule'
    for (let n = 1; ; n++) {
      const name = n === 1 ? stem : `${stem}-${n}`
      if (this.byName(name) === null) return name
    }
  }
}

function specificity(rule: HouseRule): number {
  return (rule.scope.sites ? 2 : 0) + (rule.scope.taskClasses ? 1 : 0)
}

function toRule(row: Record<string, unknown>): HouseRule {
  return {
    ruleId: String(row.rule_id),
    name: String(row.name),
    text: String(row.text),
    surface: String(row.surface) as Surface,
    scope: JSON.parse(String(row.scope)) as SkillScope,
    status: String(row.status) as RuleStatus,
    updatedAt: String(row.updated_at),
  }
}

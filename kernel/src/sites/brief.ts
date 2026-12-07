import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Policy } from '@daemon/contract'
import { uuidv7 } from '../ids.ts'
import type { HouseRule, HouseRules } from '../rules/rules.ts'
import { renderSheet } from './sheet.ts'
import type { Sites } from './sites.ts'

/**
 * The brief: what a fresh worker or checker session is told before its ritual,
 * rendered by code once per session and recorded in `leg_briefs` (which facts and rules it showed,
 * its size, the hash of its text), so probation and the scorecard can tell what each session knew.
 */

/** The site sheet's share of `brief.maxTokens`. */
const SHEET_TOKENS = 400
const CHARS_PER_TOKEN = 4
const STALE_MS = 26 * 3_600_000

export class Briefs {
  private readonly db: DatabaseSync
  private readonly sites: Sites
  private readonly rules: HouseRules | null
  private readonly policy: () => Policy
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, sites: Sites, rules?: HouseRules, policy: () => Policy, now: () => Date }) {
    this.db = deps.db
    this.sites = deps.sites
    this.rules = deps.rules ?? null
    this.policy = deps.policy
    this.now = deps.now
  }

  for(ticketId: string, session: string, role: 'worker' | 'checker'): { briefId: string | null, text: string, site: string | null } {
    const policy = this.policy()
    // The machine the legs run on: its facts and its rules, not the brain's.
    const machine = this.sites.execSite(ticketId)
    const site = this.sites.ofTicket(ticketId)
    const name = site?.name ?? null
    // The checker judges the contract, so it gets no house rules.
    const ticketClass = this.db.prepare('SELECT class FROM tickets WHERE ticket_id = ?').get(ticketId)?.class
    const rules = role === 'worker' && this.rules !== null ? this.rules.inScope('work', [...name === null ? [] : [name], machine.name], ticketClass === undefined ? null : String(ticketClass)) : []
    if (!policy.sites.notes) return this.record(ticketId, session, role, site?.siteId ?? machine.siteId, '', [], rules, name)
    if (site !== null) this.sites.measure(site)
    const stale = machine.probedAt === null || this.now().getTime() - Date.parse(machine.probedAt) > STALE_MS
    if (stale) this.sites.requestTools([], true, machine)
    const sheet = renderSheet({
      site, machine: this.sites.byId(machine.siteId)!, machineFacts: this.sites.facts.live(machine.siteId), siteFacts: site === null ? [] : this.sites.facts.live(site.siteId),
      tried: this.sites.recentSightings(machine.siteId, 'tool-missing'), short: role === 'checker', stale,
      maxChars: Math.min(SHEET_TOKENS, policy.brief.maxTokens) * CHARS_PER_TOKEN,
    })
    return this.record(ticketId, session, role, site?.siteId ?? machine.siteId, sheet.text, sheet.factIds, rules, name)
  }

  /** Adds the house rules within what is left of the budget, stores the record, and returns the text. */
  private record(ticketId: string, session: string, role: 'worker' | 'checker', siteId: string, sheet: string, factIds: string[], rules: readonly HouseRule[], site: string | null) {
    const block = rulesBlock(rules, this.policy().brief.maxTokens * CHARS_PER_TOKEN - sheet.length)
    const text = [sheet, block.text].filter(Boolean).join('\n')
    if (text === '') return { briefId: null, text, site }
    const briefId = uuidv7(this.now().getTime())
    this.db.prepare('DELETE FROM leg_briefs WHERE ticket_id = ? AND session = ?').run(ticketId, session)
    this.db.prepare(`INSERT INTO leg_briefs (brief_id, ticket_id, session, role, site_id, fact_ids, rule_ids, tokens, hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(briefId, ticketId, session, role, siteId, JSON.stringify(factIds), JSON.stringify(block.ruleIds), Math.ceil(text.length / CHARS_PER_TOKEN),
        createHash('sha256').update(text).digest('hex'), this.now().toISOString())
    return { briefId, text, site }
  }
}

/** The house rules in order, as many as fit; the last line says how many were left out. */
export function rulesBlock(rules: readonly HouseRule[], maxChars: number): { text: string, ruleIds: string[] } {
  if (rules.length === 0) return { text: '', ruleIds: [] }
  const head = '<house-rules trust="owner-approved">'
  const shown: HouseRule[] = []
  let size = head.length + 40
  for (const rule of rules) {
    const line = `${shown.length + 1}. ${rule.text}`.length + 1
    if (size + line > maxChars) break
    shown.push(rule)
    size += line
  }
  if (shown.length === 0) return { text: '', ruleIds: [] }
  const left = rules.length - shown.length
  return {
    text: [head, ...shown.map((r, i) => `${i + 1}. ${r.text}`), ...left > 0 ? [`(${left} more not shown for space.)`] : [], '</house-rules>'].join('\n'),
    ruleIds: shown.map(r => r.ruleId),
  }
}

import type { DatabaseSync } from 'node:sqlite'
import type { CandidateCard, DecisionItem, DecisionResult, Policy, Rule } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Tickets } from '../tickets/tickets.ts'
import { rulesFor } from './rules.ts'
import { validateDecision } from './validate.ts'

/**
 * The evaluation lane in the kernel: each `inferred` Trigger becomes an Eval over the
 * rules it is considered for; the host's Router claims Evals as candidate cards built by code and
 * answers with `decide`. Code validates each decision, then applies the matched rules' accept mode:
 * `observe` stores a would-accept, `auto` opens a Ticket with an `inferred` Mandate. A candidate
 * no rule covers is closed by code and never costs a model call.
 */
export class Evals {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly tickets: Tickets
  private readonly now: () => Date
  private readonly ownerThread: () => string | null

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, tickets: Tickets, now: () => Date, ownerThread: () => string | null }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.tickets = deps.tickets
    this.now = deps.now
    this.ownerThread = deps.ownerThread
  }

  /** In the gate's transaction: the Eval for an `inferred` Trigger, under this Policy revision. */
  open(triggerId: string, revision: number, policy: Policy): string {
    const source = this.db.prepare(`
      SELECT th.platform, th.platform_chat_id, th.title, e.webhook FROM triggers t
      JOIN threads th ON th.thread_id = t.thread_id JOIN envelopes e ON e.envelope_id = t.envelope_id WHERE t.trigger_id = ?
    `).get(triggerId)!
    const rules = rulesFor(policy.router.rules, {
      platform: String(source.platform), chatId: String(source.platform_chat_id),
      title: source.title === null ? null : String(source.title), webhook: source.webhook === null ? null : String(source.webhook),
    })
    const evalId = uuidv7(this.now().getTime())
    const at = this.now().toISOString()
    if (rules.length === 0) {
      this.db.prepare(`
        INSERT INTO evals (eval_id, trigger_id, policy_revision, rule_ids, state, outcome, reason, created_at, decided_at)
        VALUES (?, ?, ?, '[]', 'decided', 'no-rule', 'no rule in observe or auto mode covers this source', ?, ?)
      `).run(evalId, triggerId, revision, at, at)
      return evalId
    }
    this.db.prepare("INSERT INTO evals (eval_id, trigger_id, policy_revision, rule_ids, state, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run(evalId, triggerId, revision, JSON.stringify(rules.map(r => r.id)), at)
    return evalId
  }

  /**
   * A Policy change while Evals run. When the rules changed, every pending Eval was
   * offered under rules that no longer hold: it is discarded and its Trigger re-queued as a new
   * Eval under the new revision. Live Tickets a changed rule opened get one notice, never a
   * cancellation; their revalidation on resume fails (`Tickets.revalidate`).
   */
  policyChanged(from: number, to: number): void {
    const before = new Map(this.policy.get(from).policy.router.rules.map(r => [r.id, JSON.stringify(r)]))
    const after = this.policy.get(to).policy
    const now = new Map(after.router.rules.map(r => [r.id, JSON.stringify(r)]))
    const changed = [...new Set([...before.keys(), ...now.keys()])].filter(id => before.get(id) !== now.get(id))
    if (changed.length === 0) return
    transaction(this.db, () => {
      const pending = this.db.prepare("SELECT eval_id, trigger_id FROM evals WHERE state = 'pending' ORDER BY created_at, eval_id").all()
      for (const row of pending) {
        this.db.prepare("UPDATE evals SET state = 'discarded', reason = ?, decided_at = ? WHERE eval_id = ?")
          .run(`rules changed in Policy revision ${to}`, this.now().toISOString(), String(row.eval_id))
        this.open(String(row.trigger_id), to, after)
      }
      const noticed = this.tickets.noticeRuleChange(changed, to)
      this.ledger.append({ kind: 'router.policy-changed', actor: 'kernel', subject: `policy:${to}`, data: { changed, requeued: pending.length, noticed } })
    })
  }

  /** Each rule with its mode and the last `days` days of outcomes it was judged in (the would-accept review). */
  tally(days = 7): Array<{ id: string, mode: Rule['mode'], candidates: number, wouldAccept: number, accepted: number }> {
    const since = new Date(this.now().getTime() - days * 86_400_000).toISOString()
    const rows = this.db.prepare("SELECT rule_ids, outcome, matched_rules FROM evals WHERE state = 'decided' AND decided_at >= ?").all(since)
    return this.policy.current().policy.router.rules.map((rule) => {
      const judged = rows.filter(r => (JSON.parse(String(r.rule_ids)) as string[]).includes(rule.id))
      const matched = (outcome: string) => judged.filter(r => r.outcome === outcome && (JSON.parse(String(r.matched_rules ?? '[]')) as string[]).includes(rule.id)).length
      return { id: rule.id, mode: rule.mode, candidates: judged.length, wouldAccept: matched('would-accept'), accepted: matched('accept') }
    })
  }

  /** Would-accepts decided since `since`, newest first, for the panel. */
  wouldAccepts(since: Date, limit: number): Array<{ triggerId: string, rules: string[], title: string, quote: string, thread: string, at: string }> {
    return this.db.prepare(`
      SELECT v.trigger_id, v.matched_rules, v.title, v.evidence, v.decided_at, th.title AS thread_title, th.thread_id
      FROM evals v JOIN triggers t ON t.trigger_id = v.trigger_id JOIN threads th ON th.thread_id = t.thread_id
      WHERE v.outcome = 'would-accept' AND v.decided_at >= ? ORDER BY v.decided_at DESC LIMIT ?
    `).all(since.toISOString(), limit).map(r => ({
      triggerId: String(r.trigger_id), rules: JSON.parse(String(r.matched_rules)) as string[], title: String(r.title),
      quote: (JSON.parse(String(r.evidence)) as { wanted: string }).wanted, thread: r.thread_title === null ? String(r.thread_id) : String(r.thread_title),
      at: String(r.decided_at),
    }))
  }

  /** The digest's would-accept line for the day before `slot`, or null when there were none. */
  digestLine(slot: Date): string | null {
    const since = new Date(slot.getTime() - 86_400_000).toISOString()
    const rows = this.db.prepare("SELECT matched_rules FROM evals WHERE outcome = 'would-accept' AND decided_at >= ? AND decided_at < ?").all(since, slot.toISOString())
    if (rows.length === 0) return null
    const byRule = new Map<string, number>()
    for (const r of rows) for (const id of JSON.parse(String(r.matched_rules)) as string[]) byRule.set(id, (byRule.get(id) ?? 0) + 1)
    return `Would accept: ${rows.length} (${[...byRule].map(([id, n]) => `${id} ${n}`).join(', ')}); review them in the panel, or /mode RULE auto.`
  }

  /** `/mode` with no arguments. */
  summary(): string {
    const tally = this.tally()
    if (tally.length === 0) return 'No rules yet. Write them in policy/rules.yaml in daemon\'s home.'
    return ['Rules (last 7 days):', ...tally.map(t => `- ${t.id}: ${t.mode} (${t.candidates} judged, ${t.wouldAccept} would accept, ${t.accepted} accepted)`)].join('\n')
  }

  /** `/mode RULE MODE`: a new Policy revision; running Evals are re-queued by `policyChanged`. */
  setMode(ruleId: string, mode: Rule['mode'], actor: string): string {
    const { policy } = this.policy.current()
    const rule = policy.router.rules.find(r => r.id === ruleId)
    if (!rule) return `No rule ${ruleId}. Send /mode to list them.`
    if (rule.mode === mode) return `${ruleId} is already ${mode}.`
    const rules = policy.router.rules.map(r => (r.id === ruleId ? { ...r, mode } : r))
    const revision = this.policy.propose({ ...policy, router: { ...policy.router, rules } }, actor, `/mode ${ruleId} ${mode}`)
    const effect = { off: 'it is no longer considered', observe: 'a yes is recorded for your review', auto: 'a yes starts background work under its scope' }[mode]
    return `${ruleId} is now ${mode}: ${effect} (Policy revision ${revision}). Editing policy/rules.yaml later replaces this.`
  }

  /**
   * Up to `max` pending Evals not under a live claim, oldest first, as cards. An Eval offered
   * `maxAttempts` times without a valid decision is closed as `failed` instead.
   */
  claim(max: number): CandidateCard[] {
    const { policy } = this.policy.current()
    const settings = policy.router
    return transaction(this.db, () => {
      const now = this.now()
      const cutoff = new Date(now.getTime() - settings.claimLeaseSeconds * 1000).toISOString()
      const rows = this.db.prepare(`
        SELECT eval_id, trigger_id, rule_ids, attempts FROM evals
        WHERE state = 'pending' AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY created_at, eval_id LIMIT ?
      `).all(cutoff, max)
      const cards: CandidateCard[] = []
      for (const row of rows) {
        const evalId = String(row.eval_id)
        const attempt = Number(row.attempts) + 1
        if (attempt > settings.maxAttempts) {
          this.settle(evalId, { outcome: 'failed', reason: `no valid decision after ${settings.maxAttempts} offers` })
          this.ledger.append({ kind: 'router.failed', actor: 'kernel', subject: String(row.trigger_id), data: { evalId } })
          continue
        }
        this.db.prepare('UPDATE evals SET claimed_at = ?, attempts = ? WHERE eval_id = ?').run(now.toISOString(), attempt, evalId)
        cards.push(this.card(evalId, String(row.trigger_id), JSON.parse(String(row.rule_ids)) as string[], attempt, policy))
      }
      return cards
    })
  }

  /** `decide`: each item is validated and stored on its own; a refused item leaves the others. */
  decide(items: readonly DecisionItem[]): DecisionResult[] {
    return items.map(item => {
      try {
        return transaction(this.db, () => this.decideOne(item))
      } catch (error) {
        return { triggerId: item.triggerId, stored: null, refused: `not recorded: ${String(error).slice(0, 200)}`, ticketId: null }
      }
    })
  }

  private decideOne(item: DecisionItem): DecisionResult {
    const refuse = (refused: string): DecisionResult => ({ triggerId: item.triggerId, stored: null, refused, ticketId: null })
    // Only a card that was offered can be answered: a re-queued Eval waits for its own offer.
    const row = this.db.prepare("SELECT eval_id, rule_ids FROM evals WHERE trigger_id = ? AND state = 'pending' AND claimed_at IS NOT NULL").get(item.triggerId)
    if (!row) {
      const states = new Set(this.db.prepare('SELECT state FROM evals WHERE trigger_id = ?').all(item.triggerId).map(r => String(r.state)))
      return refuse(states.has('decided') ? 'already decided' : states.has('discarded') ? 'the rules changed since this card was offered; it will be offered again'
        : states.has('pending') ? 'not offered yet' : 'no candidate with that triggerId')
    }
    const evalId = String(row.eval_id)
    const trigger = this.trigger(item.triggerId)
    const checked = validateDecision(item, { ruleIds: JSON.parse(String(row.rule_ids)) as string[], text: trigger.text })
    if ('refused' in checked) {
      this.ledger.append({ kind: 'router.refused', actor: 'router', subject: item.triggerId, data: { reason: checked.refused } })
      return refuse(checked.refused)
    }
    const judgements = JSON.stringify(item.ruleJudgements)
    if (item.outcome === 'ignore') {
      this.settle(evalId, { outcome: 'ignore', reason: item.reason, judgements })
      return { triggerId: item.triggerId, stored: 'ignore', refused: null, ticketId: null }
    }
    const { revision, policy } = this.policy.current()
    const matched = policy.router.rules.filter(r => checked.matched.includes(r.id))
    const auto = matched.filter(r => r.mode === 'auto')
    const evidence = JSON.stringify(item.evidence)
    if (auto.length === 0) {
      this.settle(evalId, { outcome: 'would-accept', reason: item.reason, judgements, evidence, matched: matched.map(r => r.id), title: item.title! })
      this.ledger.append({ kind: 'router.would-accept', actor: 'router', subject: item.triggerId, data: { rules: matched.map(r => r.id), title: item.title } })
      return { triggerId: item.triggerId, stored: 'would-accept', refused: null, ticketId: null }
    }
    const ticketId = this.openTicket(auto, revision, policy, trigger, item)
    this.settle(evalId, { outcome: 'accept', reason: item.reason, judgements, evidence, matched: auto.map(r => r.id), title: item.title!, ticketId })
    return { triggerId: item.triggerId, stored: 'accept', refused: null, ticketId }
  }

  /** The first auto rule shapes the Ticket; every auto rule that matched is in the Mandate. */
  private openTicket(auto: readonly Rule[], revision: number, policy: Policy, trigger: ReturnType<Evals['trigger']>, item: DecisionItem): string {
    const rule = auto[0]!
    const toThread = rule.deliverTo === 'thread'
    const deliverThread = toThread ? trigger.threadId : this.ownerThread()
    if (deliverThread === null) throw new Error('the owner has no chat to deliver to yet')
    return this.tickets.createForRule({
      ruleIds: auto.map(r => r.id), policyRevision: revision, triggerId: trigger.triggerId, envelopeId: trigger.envelopeId,
      sourceThreadId: trigger.threadId, deliverThreadId: deliverThread, severity: toThread ? 'next' : 'digest',
      class: rule.ticketClass, title: item.title!, scope: rule.scope, wanted: item.evidence!.wanted,
      budgetPct: rule.budget?.weeklyPct ?? policy.caps.perTicketPct, egressAllow: policy.tickets.egressAllow,
    })
  }

  private settle(evalId: string, s: { outcome: string, reason: string, judgements?: string, evidence?: string, matched?: string[], title?: string, ticketId?: string }): void {
    this.db.prepare(`
      UPDATE evals SET state = 'decided', outcome = ?, reason = ?, judgements = ?, evidence = ?, matched_rules = ?, title = ?, ticket_id = ?, decided_at = ?
      WHERE eval_id = ?
    `).run(s.outcome, s.reason.slice(0, 500), s.judgements ?? null, s.evidence ?? null, s.matched ? JSON.stringify(s.matched) : null,
      s.title ?? null, s.ticketId ?? null, this.now().toISOString(), evalId)
  }

  private trigger(triggerId: string) {
    const row = this.db.prepare(`
      SELECT t.trigger_id, t.envelope_id, t.thread_id, t.sender_class, t.created_at, e.text, e.quoted, th.platform, th.title, a.display_name
      FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id JOIN threads th ON th.thread_id = t.thread_id
      JOIN accounts a ON a.account_id = t.account_id WHERE t.trigger_id = ?
    `).get(triggerId)
    if (!row) throw new Error(`no trigger ${triggerId}`)
    return {
      triggerId, envelopeId: String(row.envelope_id), threadId: String(row.thread_id), senderClass: String(row.sender_class),
      receivedAt: String(row.created_at), text: String(row.text), quoted: JSON.parse(String(row.quoted)) as CandidateCard['quoted'],
      platform: String(row.platform), title: row.title === null ? null : String(row.title), senderName: row.display_name === null ? null : String(row.display_name),
    }
  }

  private card(evalId: string, triggerId: string, ruleIds: readonly string[], attempt: number, policy: Policy): CandidateCard {
    const t = this.trigger(triggerId)
    const byId = new Map(policy.router.rules.map(r => [r.id, r]))
    const history = this.db.prepare(`
      SELECT v.decided_at, v.outcome, v.title FROM evals v JOIN triggers t ON t.trigger_id = v.trigger_id
      WHERE t.thread_id = ? AND v.state = 'decided' AND v.outcome != 'no-rule' ORDER BY v.decided_at DESC LIMIT ?
    `).all(t.threadId, policy.router.historyItems)
    return {
      evalId, triggerId, platform: t.platform, threadId: t.threadId, threadTitle: t.title, senderClass: t.senderClass, senderName: t.senderName,
      receivedAt: t.receivedAt, text: t.text, quoted: t.quoted, attempt,
      rules: ruleIds.flatMap((id) => {
        const rule = byId.get(id)
        return rule && rule.mode !== 'off' ? [{ id, description: rule.description, mode: rule.mode }] : []
      }),
      history: history.map(h => ({ at: String(h.decided_at), outcome: String(h.outcome), title: h.title === null ? null : String(h.title) })),
    }
  }
}

import type { DatabaseSync } from 'node:sqlite'
import type { LearnerPolicy, OutboxDraft, SkillScope } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import { textScan } from '../learner/g1.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { HouseRules, Surface } from './rules.ts'

/**
 * Lesson cards (gate GO): the kernel stores a lesson's exact text first, the owner sees
 * that text in full with Keep / Discard, and Keep puts those stored bytes on trial, whatever a model
 * says later. At most `cardsPerDay` are sent; the rest wait under `/lessons`. Only the owner's press
 * counts.
 */

export type CardOrigin = 'correction' | 'propose' | 'agent' | 'pinned'

export class LessonRefused extends Error {}

interface Card {
  readonly cardId: string
  readonly origin: CardOrigin
  readonly text: string
  readonly surface: Surface
  readonly scope: SkillScope
  readonly state: string
  readonly replaces: string | null
  readonly threadId: string | null
}

const SIMILAR = 0.5

export class LessonCards {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: () => LearnerPolicy['short']
  private readonly rules: HouseRules
  private readonly now: () => Date
  private readonly send: (draft: OutboxDraft) => { itemId: string }
  private readonly homeThread: () => string | null

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, rules: HouseRules, now: () => Date
    send: (draft: OutboxDraft) => { itemId: string }, homeThread: () => string | null
  }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = () => deps.policy.current().policy.learner.short
    this.rules = deps.rules
    this.now = deps.now
    this.send = deps.send
    this.homeThread = deps.homeThread
  }

  /** The checks every rule's text passes before anyone sees it: its length, and G1's instruction, danger and never-capture scans. */
  check(text: string): string | null {
    const max = this.policy().maxRuleChars
    if (text.trim() === '') return 'an empty rule'
    if (text.length > max) return `longer than ${max} characters`
    return textScan(text)
  }

  /** Stores a lesson, then offers it unless it is the agent's own (those wait under `/lessons`). */
  stage(input: { origin: CardOrigin, text: string, surface: Surface, scope: SkillScope, threadId: string | null, episodeId: string | null }): { cardId: string, offered: boolean } {
    const text = input.text.trim()
    const refused = this.check(text)
    if (refused !== null) throw new LessonRefused(refused)
    const cardId = uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)
    this.db.prepare(`INSERT INTO lesson_cards (card_id, origin, text, surface, scope, state, thread_id, episode_id, created_at) VALUES (?, ?, ?, ?, ?, 'staged', ?, ?, ?)`)
      .run(cardId, input.origin, text, input.surface, JSON.stringify(input.scope), input.threadId, input.episodeId, this.now().toISOString())
    this.ledger.append({ kind: 'learn.card-staged', actor: 'kernel', subject: cardId, data: { origin: input.origin, surface: input.surface } })
    return { cardId, offered: input.origin !== 'agent' && this.offer(cardId) }
  }

  /** Sends the card if today's cap allows; returns whether it went out. */
  offer(cardId: string): boolean {
    const card = this.card(cardId)
    if (card === null || card.state !== 'staged') return false
    const day = this.now().toISOString().slice(0, 10)
    const sent = Number(this.db.prepare("SELECT COUNT(*) AS n FROM lesson_cards WHERE offered_at >= ?").get(`${day}T00:00:00`)!.n)
    if (sent >= this.policy().cardsPerDay) return false
    const threadId = card.threadId ?? this.homeThread()
    if (threadId === null) return false
    const replaces = this.similar(card)
    const full = replaces === null && this.rules.trialCount() >= this.policy().maxTrial
    const text = [
      card.origin === 'propose' ? 'Rule you asked for:' : card.origin === 'correction' ? 'Lesson from your correction:' : 'Lesson to keep:',
      `"${card.text}"`,
      `Applies to: ${appliesTo(card.surface, card.scope)}.`,
      ...replaces === null ? [] : [`Replaces: ${replaces}.`],
      ...full ? [`${this.policy().maxTrial} rules are already on trial; retire one first (/lessons).`] : [],
    ].join('\n')
    const buttons = [...full ? [] : [{ id: `l:${cardId}:keep`, label: 'Keep' }], { id: `l:${cardId}:discard`, label: 'Discard' }]
    transaction(this.db, () => {
      const { itemId } = this.send({ threadId, purpose: 'result', text, buttons, idempotencyKey: `lesson:${cardId}` })
      this.db.prepare("UPDATE lesson_cards SET state = 'offered', offered_at = ?, outbox_item_id = ?, replaces = ?, thread_id = ? WHERE card_id = ?")
        .run(this.now().toISOString(), itemId, replaces, threadId, cardId)
    })
    return true
  }

  /** A Keep or Discard press: only the owner decides, once. Null when the press is not about a card. */
  press(buttonArgs: string, senderClass: string, actor: string): { cardId: string, text: string } | 'ignored' | null {
    const m = /^l:([0-9a-f]{12}):(keep|discard)$/.exec(buttonArgs)
    if (!m) return null
    const [, cardId, action] = m as unknown as [string, string, 'keep' | 'discard']
    if (senderClass !== 'owner') {
      this.ledger.append({ kind: 'learn.card-refused', actor, subject: cardId, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    const text = this.decide(cardId, action)
    return text === null ? 'ignored' : { cardId, text }
  }

  /** Keep or Discard a card that is staged or offered; null if it was already decided. */
  decide(cardId: string, action: 'keep' | 'discard'): string | null {
    const card = this.card(cardId)
    if (card === null || (card.state !== 'staged' && card.state !== 'offered')) return null
    const at = this.now().toISOString()
    if (action === 'discard') {
      this.db.prepare("UPDATE lesson_cards SET state = 'discarded', decided_at = ? WHERE card_id = ?").run(at, cardId)
      this.ledger.append({ kind: 'learn.card-discarded', actor: 'owner', subject: cardId })
      return 'Discarded; I won\'t offer it again.'
    }
    const replaces = card.replaces === null ? null : this.rules.byName(card.replaces)
    if (replaces === null && this.rules.trialCount() >= this.policy().maxTrial) return `${this.policy().maxTrial} rules are already on trial; retire one first (/lessons).`
    const rule = transaction(this.db, () => {
      this.db.prepare("UPDATE lesson_cards SET state = 'kept', decided_at = ? WHERE card_id = ?").run(at, cardId)
      return replaces === null
        ? this.rules.create({ text: card.text, surface: card.surface, scope: card.scope, source: card.origin === 'pinned' ? 'pinned' : 'card', cardId })
        : this.rules.refine(replaces.name, card.text, cardId)
    })
    return `Kept on trial as ${rule.name}. In use from the next ${card.surface === 'chat' ? 'conversation' : 'task'}. /skill rollback ${rule.name} removes it.`
  }

  /** `/lessons`: cards waiting for the owner, then rules with their probation so far. */
  lessons(): string {
    const waiting = this.db.prepare("SELECT card_id, origin, text FROM lesson_cards WHERE state IN ('staged', 'offered') ORDER BY created_at").all()
    const rules = this.rules.list()
    if (waiting.length === 0 && rules.length === 0) return 'No lessons waiting and no house rules. /teach <rule> adds one.'
    return [
      ...waiting.length === 0 ? [] : ['Waiting for you (/lessons keep N, /lessons discard N):', ...waiting.map((c, i) => `${i + 1}. "${String(c.text)}"${c.origin === 'agent' ? ' (my own)' : ''}`)],
      ...rules.length === 0 ? [] : ['House rules:', ...rules.map((r) => {
        const marks = this.db.prepare("SELECT SUM(mark = 'good') AS good, SUM(mark = 'harm') AS harm FROM rule_marks WHERE rule_id = ?").get(r.ruleId)!
        return `- ${r.name} (${r.status}; ${Number(marks.good ?? 0)} good, ${Number(marks.harm ?? 0)} harm): "${r.text}"`
      })],
    ].join('\n')
  }

  /** `/lessons keep N` and `/lessons discard N`, numbered as `/lessons` lists them. */
  decideByIndex(index: number, action: 'keep' | 'discard'): string {
    const row = this.db.prepare("SELECT card_id FROM lesson_cards WHERE state IN ('staged', 'offered') ORDER BY created_at LIMIT 1 OFFSET ?").get(index - 1)
    if (row === undefined) return `No waiting lesson ${index}. Send /lessons to list them.`
    return this.decide(String(row.card_id), action) ?? 'That lesson was already decided.'
  }

  /** Cards held back by the day's cap go out on a later day, oldest first. */
  tick(): void {
    for (const row of this.db.prepare("SELECT card_id FROM lesson_cards WHERE state = 'staged' AND origin != 'agent' ORDER BY created_at LIMIT 3").all()) {
      if (!this.offer(String(row.card_id))) return
    }
  }

  private card(cardId: string): Card | null {
    const row = this.db.prepare('SELECT * FROM lesson_cards WHERE card_id = ?').get(cardId)
    if (row === undefined) return null
    return {
      cardId, origin: String(row.origin) as CardOrigin, text: String(row.text), surface: String(row.surface) as Surface,
      scope: JSON.parse(String(row.scope)) as SkillScope, state: String(row.state), replaces: row.replaces === null ? null : String(row.replaces),
      threadId: row.thread_id === null ? null : String(row.thread_id),
    }
  }

  /** A live rule on the same surface whose words mostly match: Keep then refines it instead of adding a second rule. */
  private similar(card: Card): string | null {
    const mine = wordSet(card.text)
    let best: { name: string, score: number } | null = null
    for (const rule of this.rules.list(['trial', 'active']).filter(r => r.surface === card.surface)) {
      const theirs = wordSet(rule.text)
      const shared = [...mine].filter(w => theirs.has(w)).length
      const score = shared / (new Set([...mine, ...theirs]).size || 1)
      if (score >= SIMILAR && (best === null || score > best.score)) best = { name: rule.name, score }
    }
    return best?.name ?? null
  }
}

export function appliesTo(surface: Surface, scope: SkillScope): string {
  if (surface === 'chat') return 'how I talk with you'
  const classes = scope.taskClasses ? ` (${scope.taskClasses.join(', ')})` : ''
  return `background work${classes}, ${scope.sites ? `in ${scope.sites.join(', ')}` : 'all projects'}`
}

function wordSet(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(w => w.length > 2))
}

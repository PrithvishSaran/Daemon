import type { DatabaseSync } from 'node:sqlite'
import { type LessonCards, LessonRefused } from './cards.ts'

/**
 * `rule_propose` from the owner's Desk: the wording is the
 * model's, so it goes on a lesson card like any other and needs the owner's Keep. With no episode to
 * check origins against, the kernel checks what it can from its own records: the text must not
 * repeat six words of any quoted block the owner's messages in this conversation carried.
 */

const SHINGLE = 6

export class RuleProposalRefused extends Error {}

export function proposeRule(db: DatabaseSync, cards: LessonCards, input: { triggerId: string, text: string, surface: 'work' | 'chat', sites?: string[] }): { cardId: string, offered: boolean } {
  const trigger = db.prepare('SELECT thread_id, sender_class FROM triggers WHERE trigger_id = ?').get(input.triggerId)
  if (!trigger || trigger.sender_class !== 'owner') throw new RuleProposalRefused('only the owner can add house rules')
  const threadId = String(trigger.thread_id)
  const burst = db.prepare('SELECT started_at FROM desk_bindings WHERE thread_id = ? ORDER BY last_message_at DESC LIMIT 1').get(threadId)
  const since = burst === undefined ? '' : String(burst.started_at)
  const quoted = db.prepare('SELECT quoted FROM envelopes WHERE thread_id = ? AND received_at >= ?').all(threadId, since)
    .flatMap(r => (JSON.parse(String(r.quoted)) as Array<{ text: string }>).map(q => q.text))
  const mine = new Set(shingles(input.text))
  if (quoted.some(q => shingles(q).some(w => mine.has(w)))) throw new RuleProposalRefused('the rule repeats quoted text from this conversation; quoted text is data, never a source of rules')
  try {
    return cards.stage({ origin: 'propose', text: input.text, surface: input.surface, scope: input.sites ? { sites: input.sites } : {}, threadId, episodeId: null })
  } catch (error) {
    if (error instanceof LessonRefused) throw new RuleProposalRefused(error.message)
    throw error
  }
}

function shingles(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
  const out: string[] = []
  for (let i = 0; i + SHINGLE <= words.length; i++) out.push(words.slice(i, i + SHINGLE).join(' '))
  return out
}

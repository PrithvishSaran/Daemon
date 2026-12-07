import type { DecisionItem } from '@daemon/contract'

/**
 * Code checks on one Router decision (superagent `src/policy.ts:40–53`), before
 * anything is stored: every rule offered on the card is judged exactly once, matched or not; an
 * accept needs at least one matched rule, a title, and quoted evidence that the message targets
 * this installation's scope, that someone wants it done, and that nothing is left to design. Each
 * quote must be an exact part of the candidate's own text (whitespace and case aside).
 */
export function validateDecision(item: DecisionItem, offered: { ruleIds: readonly string[], text: string }): { matched: string[] } | { refused: string } {
  const judged = item.ruleJudgements.map(j => j.ruleId)
  const unique = new Set(judged)
  const missing = offered.ruleIds.filter(id => !unique.has(id))
  const extra = judged.filter(id => !offered.ruleIds.includes(id))
  if (unique.size !== judged.length || missing.length > 0 || extra.length > 0) {
    return { refused: `judge every rule on the card exactly once (expected ${offered.ruleIds.join(', ') || 'none'}${missing.length ? `; missing ${missing.join(', ')}` : ''}${extra.length ? `; not on the card ${[...new Set(extra)].join(', ')}` : ''}${unique.size !== judged.length ? '; a rule was judged twice' : ''})` }
  }
  const matched = item.ruleJudgements.filter(j => j.matched).map(j => j.ruleId)
  if (item.outcome === 'ignore') return { matched }
  if (matched.length === 0) return { refused: 'an accept needs at least one matched rule' }
  if (item.title === undefined) return { refused: 'an accept needs a title' }
  if (item.evidence === undefined) return { refused: 'an accept needs evidence: exact quotes for scope, wanted and settled' }
  const text = normalize(offered.text)
  const notQuoted = (['scope', 'wanted', 'settled'] as const).filter((fact) => {
    const quote = normalize(item.evidence![fact])
    return quote.length < 3 || !text.includes(quote)
  })
  if (notQuoted.length > 0) return { refused: `evidence must quote the message exactly; not found: ${notQuoted.join(', ')}` }
  return { matched }
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

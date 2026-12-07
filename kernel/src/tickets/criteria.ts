import type { Criterion } from '@daemon/contract'

/**
 * Done criteria: a criterion's `quote` must be the requester's own words, checked by
 * code; one without a quote is shown as "(assumed)". The ack renders them, so the requester sees
 * exactly what "done" will mean before any work starts.
 */

export interface CheckedCriterion {
  readonly text: string
  readonly quote: string | null
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Returns the criteria, or the quotes that are not substrings of anything the requester wrote. */
export function checkQuotes(criteria: readonly Criterion[], requesterTexts: readonly string[]): { ok: CheckedCriterion[] } | { missing: string[] } {
  const haystack = requesterTexts.map(normalize)
  const missing = criteria
    .filter(c => c.quote !== undefined && !haystack.some(text => text.includes(normalize(c.quote!))))
    .map(c => c.quote!)
  if (missing.length > 0) return { missing }
  return { ok: criteria.map(c => ({ text: c.text, quote: c.quote ?? null })) }
}

export function renderAck(title: string, criteria: readonly CheckedCriterion[]): string {
  const done = criteria.map(c => (c.quote === null ? `${c.text} (assumed)` : `${c.text} (you said "${c.quote}")`)).join('; ')
  return `On it: ${title}. Done when: ${done}.`
}

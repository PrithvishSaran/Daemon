import { sentences } from '../book/rules.ts'

/**
 * Stated facts by rule: deterministic patterns over the owner's own sentences, stored
 * verbatim. Nothing is paraphrased, so a fact is always an exact substring of what was said.
 */

export interface FactHit {
  readonly kind: 'pinned' | 'stated'
  /** Exact substring of the sentence, trailing punctuation trimmed. */
  readonly text: string
  readonly quote: string
}

/** "remember (that) …" addressed to daemon; also "please/can you remember …". */
const PIN = /^(?:(?:ok|okay|also|and|please|pls)[, ]+)*(?:(?:can|could|would) you (?:please )?)?remember (?:that )?(.{3,})$/i

const STATED: readonly RegExp[] = [
  /\bI (?:prefer|'d rather|would rather)\b.{3,}/i,
  /\bI like\b.{3,}\bbetter\b.*/i,
  /\bI (?:always|never|usually)\b.{3,}/i,
  /\bdon't ever\b.{3,}/i,
  /\bmy [a-z]+(?: [a-z]+)? is\b.{2,}/i,
  /\bcall me\b.{2,}/i,
  /\bI work (?:at|on|for)\b.{2,}/i,
  /\bI(?:'m| am) using\b.{2,}/i,
]

export function extractFacts(text: string, options: { addressed: boolean }): FactHit[] {
  const hits: FactHit[] = []
  for (const sentence of sentences(text)) {
    if (sentence.trimEnd().endsWith('?')) continue
    const pin = options.addressed ? PIN.exec(sentence) : null
    if (pin) {
      hits.push({ kind: 'pinned', text: trim(pin[1]!), quote: sentence })
      continue
    }
    for (const re of STATED) {
      const m = re.exec(sentence)
      if (m) {
        hits.push({ kind: 'stated', text: trim(sentence.slice(m.index)), quote: sentence })
        break
      }
    }
  }
  return hits
}

function trim(s: string): string {
  return s.trim().replace(/[\s.!,;:]+$/, '')
}

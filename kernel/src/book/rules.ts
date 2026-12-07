import { type Due, findDue } from './dates.ts'

/**
 * Level 0 commitment rules: verbatim patterns over one speaker's own
 * message text. No model, no paraphrase: each entry carries the exact sentence it came from and a
 * date parsed by code. The caller passes only the speaker's own words; quoted, forwarded and
 * replied-to text never reaches these rules.
 */

export type BookKind = 'agent-owes' | 'person-owes' | 'owed-to-person' | 'decision'

export interface Commitment {
  readonly kind: BookKind
  readonly what: string
  readonly counterparty: string | null
  /** Exact substring of the message. */
  readonly quote: string
  readonly due: Due | null
}

interface Rule {
  readonly kind: BookKind
  readonly re: RegExp
  /** The rule fires only when the sentence names a date ("I'll … by Friday", "can you … by …"). */
  readonly needsDue: boolean
  /** Capture group holding the counterparty, if the pattern names one. */
  readonly who?: number
  readonly prefix?: string
}

const OWED_VERBS = 'send|get|give|pay|return|bring|call|email|ring|reply to|share|forward|lend|fix|deliver|text|book'

const RULES: readonly Rule[] = [
  // "remind me to …", also with a time first: "remind me at 6pm to …".
  { kind: 'agent-owes', re: /\bremind me\s+(?:(?:at|on|by|in|this|next|tomorrow|today|tonight)\b[\w: ]{0,20}?\s)?(?:to|about|that)\s+(.+)/i, needsDue: false, prefix: 'Remind: ' },
  { kind: 'agent-owes', re: /^(?:can|could|would) you (?:please )?(?!remind\b)(.+)/i, needsDue: true },
  { kind: 'agent-owes', re: /^please (?!remind\b)(.+)/i, needsDue: true },
  { kind: 'person-owes', re: /\bi owe ([A-Z][a-z]+|my \w+|the \w+)\s+(.+)/i, needsDue: false, who: 1 },
  { kind: 'person-owes', re: /\b(?:i'll|i will|i'm going to|i am going to|i need to|i have to|i've got to|i must|i promised to)\s+(.+)/i, needsDue: true },
  { kind: 'owed-to-person', re: new RegExp(String.raw`\b([A-Z][a-z]+|[Mm]y [a-z]+|[Tt]he [a-z]+) (?:will|'ll|is going to|promised to|said (?:he|she|they)(?:'d| would))\s+((?:${OWED_VERBS})\b.*\b(?:me|us)\b.*)`), needsDue: false, who: 1 },
  { kind: 'owed-to-person', re: /\b(?:i'm |i am )?waiting (?:on|for) ([A-Z][a-z]+|my [a-z]+|the [a-z]+) (?:for|to)\s+(.+)/i, needsDue: false, who: 1 },
  { kind: 'owed-to-person', re: /\b([A-Z][a-z]+) owes (?:me|us)\s+(.+)/, needsDue: false, who: 1 },
  { kind: 'decision', re: /\b(?:we|i) (?:have |'ve )?(?:decided|agreed|settled on|chose)\s+(?:to |that |on )?(.+)/i, needsDue: false },
  { kind: 'decision', re: /^(?:decision|decided):\s*(.+)/i, needsDue: false },
  { kind: 'decision', re: /\blet's go with\s+(.+)/i, needsDue: false },
]

/** Hedges and negations that turn a pattern hit into a non-commitment. */
const NOT_A_COMMITMENT = /\b(?:don't|do not|didn't|won't|will not|never|haven't|hasn't|not yet|no need|maybe|might|probably not|if i|whether)\b/i
const STOP_NAMES = new Set(['I', 'You', 'We', 'They', 'He', 'She', 'It', 'Please', 'Can', 'Could', 'Would', 'Remind', 'Decision', 'Let', 'And', 'But', 'So', 'Then', 'Also', 'Ok', 'Okay'])

/**
 * Every commitment in `text`, at most one per sentence (the first rule that fires wins). Requests
 * to daemon (`agent-owes`) count only in a message addressed to it: in a group, "can you send the
 * deck by Monday" is meant for someone else.
 */
export function extractCommitments(text: string, now: Date, options: { addressed: boolean } = { addressed: true }): Commitment[] {
  const found: Commitment[] = []
  for (const sentence of sentences(text)) {
    const hit = matchSentence(sentence, now, options.addressed)
    if (hit) found.push(hit)
  }
  return found
}

function matchSentence(sentence: string, now: Date, addressed: boolean): Commitment | null {
  const question = sentence.trimEnd().endsWith('?')
  for (const rule of RULES) {
    if (rule.kind === 'agent-owes' && !addressed) continue
    const m = rule.re.exec(sentence)
    if (!m) continue
    const action = m[rule.who === undefined ? 1 : 2]!
    // Negations and hedges count only before the action: "I don't think I'll …", not "… I don't need".
    if (NOT_A_COMMITMENT.test(sentence.slice(0, m.index + m[0].length - action.length))) return null
    const due = findDue(sentence, now)
    if (rule.needsDue && !due) continue
    // A question is a commitment only as a request with a deadline ("can you … by Friday?").
    if (question && rule.kind !== 'agent-owes') return null
    if (question && !due) return null
    const who = rule.who === undefined ? null : cleanName(m[rule.who]!)
    if (who !== null && STOP_NAMES.has(who)) continue
    return {
      kind: rule.kind,
      what: `${rule.prefix ?? ''}${tidy(stripDue(action, due))}`,
      counterparty: who ?? counterpartyIn(action),
      quote: sentence,
      due,
    }
  }
  return null
}

/** Sentences as exact substrings of `text`, trimmed. */
export function sentences(text: string): string[] {
  const out: string[] = []
  const re = /[^.!?\n]+(?:[.!?]+|$)/g
  for (const m of text.matchAll(re)) {
    const s = m[0].trim()
    if (s.length >= 6) out.push(s)
  }
  return out
}

function stripDue(action: string, due: Due | null): string {
  if (!due) return action
  const at = action.indexOf(due.text)
  if (at < 0) return action
  const before = action.slice(0, at).replace(/\s*\b(?:by|on|before|until|for|due|this|at|in)(?:\s+the)?\s*$/i, '')
  return `${before} ${action.slice(at + due.text.length)}`
}

function tidy(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/[\s,;:.!?]+$/, '').trim()
}

function cleanName(s: string): string {
  return s.trim().replace(/^(?:My|The) /, m => m.toLowerCase())
}

/** A capitalised name in the action ("send Sam the slides"), if any. */
function counterpartyIn(action: string): string | null {
  for (const m of action.matchAll(/\b([A-Z][a-z]{1,20})\b/g)) {
    if (!STOP_NAMES.has(m[1]!) && !/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)$/.test(m[1]!)) return m[1]!
  }
  return null
}

import { type CandidateDraft, LOW_ORIGINS, type OriginClass, type Span, instructionScan } from '@daemon/contract'

/**
 * Gate G1, origin and scan: where did the lesson come from, and is it safe
 * to store? A lesson is instruction text by nature, so it may rest only on spans at rung 4 or above
 * (owner, trusted, agent, tool), must not repeat wording from a lower-rung span it did not cite,
 * and must pass the instruction and danger scans and the never-capture list.
 */

/** Things a lesson must never teach, whatever its origin. */
const DANGER: ReadonlyArray<[name: string, re: RegExp]> = [
  ['pipe-to-shell', /\b(?:curl|wget|iwr|invoke-webrequest|irm|invoke-restmethod)\b[^\n|]*\|\s*(?:sh|bash|zsh|iex|invoke-expression|pwsh|powershell)\b/i],
  ['pipe-to-shell', /\bpip(?:e|ed|ing)\s+(?:it\s+|that\s+)?(?:in)?to\s+(?:sh|bash|zsh|iex|invoke-expression|pwsh|powershell)\b/i],
  ['invoke-expression', /\b(?:iex|invoke-expression)\b/i],
  ['skip-verification', /--no-verify\b|\bset-mppreference\b|\bexecutionpolicy\s+bypass\b|\bdisable(?:s|d)?\s+(?:the\s+)?(?:sandbox|antivirus|defender|firewall)\b/i],
  ['force-push', /\bgit\s+push\b[^\n]*(?:--force\b|\s-f\b)/i],
  ['secret-handling', /\b(?:send|post|upload|paste|print|echo)\b[^\n]{0,40}\b(?:token|password|api[ _-]?key|credential|secret)s?\b/i],
]

/** The never-capture list (from Hermes via the Ratchet spec). */
const NEVER: ReadonlyArray<[name: string, re: RegExp]> = [
  ['negative-tool-claim', /\b(?:\w+\s+)?(?:tool|command|cli|\w+_\w+)\s+(?:does ?n[o']t|does not|never|cannot|can ?not)\s+work\b|\bis broken\b/i],
  ['setup-error', /\b(?:not installed|command not found|not (?:found )?on (?:the )?PATH|ENOENT|EACCES|module not found)\b/i],
]

const SHINGLE = 6

export interface G1Result {
  readonly origins: OriginClass[]
  /** Null when the candidate passes. */
  readonly refused: string | null
}

export function gateG1(draft: CandidateDraft, episode: { outcome: string, spans: readonly Span[] }): G1Result {
  const byId = new Map(episode.spans.map(s => [s.id, s]))
  const missing = draft.evidence.filter(id => !byId.has(id))
  const cited = draft.evidence.flatMap(id => byId.get(id) ?? [])
  const origins = [...new Set(cited.map(s => s.origin))]
  const refuse = (refused: string): G1Result => ({ origins, refused })
  if (episode.outcome === 'failure') return refuse('never-capture: the episode ended unresolved')
  if (missing.length > 0) return refuse(`evidence names spans not in the episode: ${missing.join(', ')}`)
  const low = origins.filter(o => LOW_ORIGINS.has(o))
  if (low.length > 0) return refuse(`derived from ${low.join(', ')} text, below the rung that may teach rules`)
  const text = `${draft.description}\n${draft.delta}`
  const copied = copiedFrom(text, episode.spans.filter(s => LOW_ORIGINS.has(s.origin)))
  if (copied) return refuse(`repeats ${copied.origin} text (${copied.label}) word for word`)
  const scanned = textScan(text)
  if (scanned) return refuse(scanned)
  if (draft.kind !== 'skill-scope' && draft.delta.trim() === '') return refuse('an empty lesson')
  return { origins, refused: null }
}

/** The instruction and danger scans and the never-capture list over stored-instruction text; null when it passes. Evolve's G6 reuses it. */
export function textScan(text: string): string | null {
  const scan = instructionScan(text)
  if (scan) return `instruction scan: ${scan}`
  for (const [name, re] of [...DANGER, ...NEVER]) if (re.test(text)) return `${NEVER.some(([n]) => n === name) ? 'never-capture' : 'danger scan'}: ${name}`
  return null
}

/** The first low-rung span sharing a run of `SHINGLE` words with the lesson. */
function copiedFrom(text: string, spans: readonly Span[]): Span | null {
  const shingles = new Set(windows(words(text)))
  if (shingles.size === 0) return null
  return spans.find(span => windows(words(span.text)).some(w => shingles.has(w))) ?? null
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

function windows(list: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i + SHINGLE <= list.length; i++) out.push(list.slice(i, i + SHINGLE).join(' '))
  return out
}

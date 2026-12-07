import { BATCH_MAX_CONCLUSIONS, CONCLUSION_TEXT_MAX, type Conclusion, type ConclusionBatch, EPISODE_WORDS_MAX, instructionScan } from '@daemon/contract'

/**
 * The gate between the deriver's output and memory, which Honcho does not have.
 * Plain code, item by item: what fails is rejected with a reason and logged, the rest is kept.
 */

export interface BatchMessage {
  readonly personId: string
  readonly role: 'person' | 'agent'
  readonly text: string
}

export interface ValidationInput {
  /** The Person the batch is about: Level 1 is owner only, so it is the only allowed `about`. */
  readonly personId: string
  /** The batch's messages by id; evidence may cite only these. */
  readonly messages: ReadonlyMap<string, BatchMessage>
  /** Active facts by id, with their Person, for premises and supersedes. */
  readonly activeFacts: ReadonlyMap<string, { personId: string }>
}

export interface AcceptedConclusion extends Conclusion {
  readonly index: number
}

export interface Validated {
  readonly accepted: AcceptedConclusion[]
  readonly supersedes: Array<{ factId: string, byIndex: number }>
  readonly episodeSummary: string | null
  readonly rejected: Array<{ item: string, reason: string }>
}

const KEYWORDS_MAX = 8

export function validateBatch(batch: ConclusionBatch, input: ValidationInput): Validated {
  const rejected: Validated['rejected'] = []
  const accepted: AcceptedConclusion[] = []
  batch.conclusions.forEach((c, index) => {
    const reason = index >= BATCH_MAX_CONCLUSIONS ? `more than ${BATCH_MAX_CONCLUSIONS} conclusions` : conclusionProblem(c, input)
    if (reason) rejected.push({ item: `conclusion ${index}`, reason })
    else accepted.push({ ...c, index, text: c.text.trim(), keywords: cleanKeywords(c.keywords) })
  })

  const keptIndexes = new Set(accepted.map(c => c.index))
  const supersedes: Validated['supersedes'] = []
  for (const s of batch.supersedes) {
    const fact = input.activeFacts.get(s.factId)
    const reason = !fact ? 'supersedes a fact that is not active'
      : fact.personId !== input.personId ? 'supersedes a fact about someone else'
        : !keptIndexes.has(s.byIndex) ? 'its replacing conclusion was not accepted'
          : null
    if (reason) rejected.push({ item: `supersede ${s.factId}`, reason })
    else supersedes.push({ factId: s.factId, byIndex: s.byIndex })
  }

  let episodeSummary: string | null = batch.episodeSummary.trim()
  if (episodeSummary !== '' && instructionScan(episodeSummary)) {
    rejected.push({ item: 'episode summary', reason: `instruction scan: ${instructionScan(episodeSummary)}` })
    episodeSummary = null
  }
  if (episodeSummary !== null) {
    const words = episodeSummary.split(/\s+/).filter(Boolean)
    episodeSummary = words.length === 0 ? null : words.slice(0, EPISODE_WORDS_MAX).join(' ')
  }
  return { accepted, supersedes, episodeSummary, rejected }
}

function conclusionProblem(c: Conclusion, input: ValidationInput): string | null {
  const text = c.text.trim()
  if (c.about !== input.personId) return 'about someone memory does not keep'
  if (text === '' || text.length > CONCLUSION_TEXT_MAX) return `text must be 1–${CONCLUSION_TEXT_MAX} characters`
  if (c.confidence === 'low') return 'low confidence'
  const scan = instructionScan(text)
  if (scan) return `instruction scan: ${scan}`
  if (c.evidence.length === 0) return 'no evidence'
  for (const e of c.evidence) {
    const message = input.messages.get(e.messageId)
    if (!message) return `evidence cites ${e.messageId}, which is not in this batch`
    if (e.quote.trim() === '' || !message.text.includes(e.quote)) return `quote is not an exact part of ${e.messageId}`
    // The agent's own replies can support a deduction, never a statement the Person made.
    if (c.kind === 'explicit' && (message.role !== 'person' || message.personId !== c.about)) return `explicit evidence ${e.messageId} was not written by the person`
  }
  if (c.kind === 'deductive') {
    if (c.premises.length === 0) return 'deductive without premises'
    for (const p of c.premises) {
      if (input.activeFacts.get(p)?.personId !== c.about) return `premise ${p} is not an active fact about the person`
    }
  }
  return null
}

function cleanKeywords(keywords: readonly string[]): string[] {
  const kept = keywords.map(k => k.trim().toLowerCase()).filter(k => k !== '' && k.length <= 40 && instructionScan(k) === null)
  return [...new Set(kept)].slice(0, KEYWORDS_MAX)
}

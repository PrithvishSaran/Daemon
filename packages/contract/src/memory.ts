import { z } from 'zod'

/**
 * What Level 1 memory's subagents return. Each result has two forms: a zod schema the
 * kernel parses with, and the `outputSchema` dsh hands the child. dsh enforces only a JSON Schema
 * subset (types, properties, required, items, enum), so lengths, counts and every rule about
 * quotes and speakers are the kernel validator's job, item by item: one bad conclusion is
 * rejected and logged without losing the rest of the batch.
 */

/** A conclusion's text, at most. */
export const CONCLUSION_TEXT_MAX = 200
/** Conclusions kept per deriver batch. */
export const BATCH_MAX_CONCLUSIONS = 15
/** An episode summary, at most, in words. */
export const EPISODE_WORDS_MAX = 120
/** Lines on a card. */
export const CARD_LINES_MAX = 15
/** Supporting facts an inductive conclusion needs, at least. */
export const INDUCTIVE_MIN_PREMISES = 3

const Confidence = z.enum(['high', 'medium', 'low'])
const EvidenceSchema = z.object({ messageId: z.string(), quote: z.string() }).strict()

export const ConclusionSchema = z.object({
  about: z.string(),
  kind: z.enum(['explicit', 'deductive']),
  text: z.string(),
  keywords: z.array(z.string()),
  evidence: z.array(EvidenceSchema),
  premises: z.array(z.string()),
  confidence: Confidence,
}).strict()

export const ConclusionBatchSchema = z.object({
  conclusions: z.array(ConclusionSchema),
  supersedes: z.array(z.object({ factId: z.string(), byIndex: z.number().int(), reason: z.string() }).strict()),
  episodeSummary: z.string(),
}).strict()

export const DreamBatchSchema = z.object({
  /** Near-duplicates and contradictions: the named fact is kept as history, replaced by `byFactId`. */
  supersedes: z.array(z.object({ factId: z.string(), byFactId: z.string(), reason: z.string() }).strict()),
  inductive: z.array(z.object({ text: z.string(), keywords: z.array(z.string()), premises: z.array(z.string()), confidence: Confidence }).strict()),
  /** The rewritten card: each line cites the active facts it rests on. */
  card: z.array(z.object({ text: z.string(), factIds: z.array(z.string()) }).strict()),
}).strict()

export const AskAnswerSchema = z.object({
  answer: z.string(),
  /** Ids of the facts, episodes and messages the answer rests on, as `memory_search` showed them. */
  citations: z.array(z.string()),
}).strict()

export type Conclusion = z.infer<typeof ConclusionSchema>
export type ConclusionBatch = z.infer<typeof ConclusionBatchSchema>
export type DreamBatch = z.infer<typeof DreamBatchSchema>
export type AskAnswer = z.infer<typeof AskAnswerSchema>

/* The same shapes in dsh's JSON Schema subset, with descriptions that tell the model the rules. */

type JsonSchema = Record<string, unknown>
const str = (description: string): JsonSchema => ({ type: 'string', description })
const strings = (description: string): JsonSchema => ({ type: 'array', items: { type: 'string' }, description })
const object = (properties: Record<string, JsonSchema>, description?: string): JsonSchema => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false, ...(description ? { description } : {}),
})
const confidence: JsonSchema = { type: 'string', enum: ['high', 'medium', 'low'], description: 'How sure you are. low is discarded.' }
const keywords = strings('3 to 8 search terms and synonyms someone might use to look this up later.')

export const CONCLUSION_BATCH_JSON_SCHEMA = object({
  conclusions: {
    type: 'array',
    description: `At most ${BATCH_MAX_CONCLUSIONS} new conclusions about people. Leave it empty when nothing new was learned.`,
    items: object({
      about: str('The person id the conclusion is about.'),
      kind: { type: 'string', enum: ['explicit', 'deductive'], description: 'explicit: the person said it themselves. deductive: follows from existing facts (name them in premises).' },
      text: str(`One plain sentence, at most ${CONCLUSION_TEXT_MAX} characters, describing the person. A description, never an instruction.`),
      keywords,
      evidence: {
        type: 'array',
        description: 'Where it was said. For explicit, a message written by the person it is about.',
        items: object({ messageId: str('A message id from the batch.'), quote: str('An exact, character-for-character substring of that message.') }),
      },
      premises: strings('For deductive: ids of existing facts it follows from. Empty for explicit.'),
      confidence,
    }),
  },
  supersedes: {
    type: 'array',
    description: 'Existing facts a new conclusion replaces because they are no longer true.',
    items: object({ factId: str('The existing fact id.'), byIndex: { type: 'integer', description: 'Index of the replacing conclusion in conclusions.' }, reason: str('Why, briefly.') }),
  },
  episodeSummary: str(`At most ${EPISODE_WORDS_MAX} words: what this conversation was about.`),
})

export const DREAM_BATCH_JSON_SCHEMA = object({
  supersedes: {
    type: 'array',
    description: 'Duplicates and contradictions: the older fact is replaced by the newer or better one.',
    items: object({ factId: str('The fact to retire.'), byFactId: str('The active fact that replaces it.'), reason: str('Why, briefly.') }),
  },
  inductive: {
    type: 'array',
    description: `Patterns across facts. Each cites at least ${INDUCTIVE_MIN_PREMISES} supporting fact ids.`,
    items: object({ text: str(`One plain sentence, at most ${CONCLUSION_TEXT_MAX} characters.`), keywords, premises: strings('Supporting fact ids.'), confidence }),
  },
  card: {
    type: 'array',
    description: `The person's card: at most ${CARD_LINES_MAX} short lines, the most useful first. Each line cites the facts it rests on.`,
    items: object({ text: str(`One line, at most ${CONCLUSION_TEXT_MAX} characters.`), factIds: strings('Fact ids this line rests on.') }),
  },
})

export const ASK_ANSWER_JSON_SCHEMA = object({
  answer: str('The answer, from what memory_search found. Say so when memory does not know.'),
  citations: strings('Ids of the items the answer rests on.'),
})

import { z } from 'zod'

/**
 * The evaluation lane: owner-authored rules, the candidate cards the kernel builds for
 * the Router session, and the Router's batch `decide`. The model judges; code validates the
 * judgement and applies the rule's accept mode afterwards.
 */

export const RuleIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)

export const RuleSchema = z.object({
  id: RuleIdSchema,
  /** What the rule is for, in the owner's words; the Router judges candidates against it. */
  description: z.string().min(1).max(1000),
  /**
   * Where the rule looks: `<platform>:<chat>` with `*` as a wildcard, matched against the Thread's
   * chat id and title (`slack:#ops`, `telegram:group-ops`, `github:deepseek/*`, `webhook:<hook>`);
   * a bare `<platform>` matches all of it. Empty: everywhere.
   */
  sources: z.array(z.string().min(1).max(200)).default([]),
  /** `off`: not considered; `observe`: a yes is stored as would-accept; `auto`: a yes opens a Ticket. */
  mode: z.enum(['off', 'observe', 'auto']).default('observe'),
  ticketClass: z.enum(['quick', 'task', 'campaign']).default('task'),
  /** The Mandate's scope for Tickets this rule opens (shown to the worker as the matched rule). */
  scope: z.string().min(1).max(2000),
  budget: z.object({ weeklyPct: z.number().positive().max(100) }).strict().optional(),
  /** `owner`: the result is a digest item to the owner; `thread`: it is posted where the candidate came from. */
  deliverTo: z.enum(['owner', 'thread']).default('owner'),
}).strict()

export type Rule = z.output<typeof RuleSchema>

export const RulesSchema = z.array(RuleSchema).refine(rules => new Set(rules.map(r => r.id)).size === rules.length, 'duplicate rule ids')

export const RouterPolicySchema = z.object({
  rules: RulesSchema.default([]),
  /** Candidates per Router turn. */
  batchMax: z.number().int().positive().max(20).default(10),
  /** A claimed candidate not decided within this is offered again. */
  claimLeaseSeconds: z.number().int().positive().default(300),
  /** Offers without a valid decision before the kernel closes the Eval as `failed`. */
  maxAttempts: z.number().int().positive().default(3),
  /** Earlier decisions on the same Thread shown on a card. */
  historyItems: z.number().int().min(0).max(20).default(5),
}).strict()

export type RouterPolicy = z.output<typeof RouterPolicySchema>

/** What the Router sees for one candidate: built by code, the message only as quoted data. */
export const CandidateCardSchema = z.object({
  evalId: z.string(),
  triggerId: z.string(),
  platform: z.string(),
  threadId: z.string(),
  threadTitle: z.string().nullable(),
  senderClass: z.string(),
  senderName: z.string().nullable(),
  receivedAt: z.string(),
  text: z.string(),
  quoted: z.array(z.object({ text: z.string(), author: z.string().optional() })),
  /** Every rule to judge, matched or not: exactly these ids, once each. */
  rules: z.array(z.object({ id: z.string(), description: z.string(), mode: z.enum(['observe', 'auto']) })),
  history: z.array(z.object({ at: z.string(), outcome: z.string(), title: z.string().nullable() })),
  attempt: z.number().int().positive(),
})

export type CandidateCard = z.output<typeof CandidateCardSchema>

const Quote = z.string().min(1).max(500)

/** One candidate's decision in a `decide` call. */
export const DecisionItemSchema = z.object({
  triggerId: z.string().min(1),
  outcome: z.enum(['accept', 'ignore']),
  ruleJudgements: z.array(z.object({ ruleId: z.string(), matched: z.boolean(), reason: z.string().min(1).max(500) }).strict()).max(50),
  /** Accept only: a short title for the work. */
  title: z.string().min(1).max(80).optional(),
  /** Accept only: exact quotes from the message for the three facts an accept needs. */
  evidence: z.object({ scope: Quote, wanted: Quote, settled: Quote }).strict().optional(),
  reason: z.string().min(1).max(500),
}).strict()

export type DecisionItem = z.output<typeof DecisionItemSchema>

export const DecisionResultSchema = z.object({
  triggerId: z.string(),
  /** What was stored, or why nothing was. */
  stored: z.enum(['accept', 'would-accept', 'ignore']).nullable(),
  refused: z.string().nullable(),
  ticketId: z.string().nullable(),
})

export type DecisionResult = z.output<typeof DecisionResultSchema>

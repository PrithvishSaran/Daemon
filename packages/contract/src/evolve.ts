import { z } from 'zod'

/**
 * Evolve: what the host's search round receives and returns. A round evaluates a
 * parent skill variant if it has no scores yet, asks one reflective mutation for a child, and
 * scores the child on validation replays and the hidden holdout; the kernel judges.
 */

const ReplayCheckSchema = z.object({ id: z.string(), command: z.string(), expectExit: z.number().int(), expectOutput: z.string().optional(), timeoutSeconds: z.number().int() })

export const EvolveReplaySchema = z.object({
  site: z.string().nullable(), taskClass: z.string(), replayId: z.string(), request: z.string(), repoPath: z.string(), baseCommit: z.string(), checks: z.array(ReplayCheckSchema),
})

export const EvolveWorkSchema = z.object({
  roundId: z.string(),
  skill: z.object({ name: z.string(), description: z.string() }),
  parent: z.object({ variantId: z.string(), body: z.string(), evaluated: z.boolean() }),
  /** The parent's failed validation runs (never holdout): what the mutation reflects on. */
  failures: z.array(z.object({ request: z.string(), checks: z.array(z.object({ id: z.string(), output: z.string() })) })),
  validation: z.array(EvolveReplaySchema),
  holdout: z.array(EvolveReplaySchema),
  seeds: z.number().int(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh']),
  minutes: z.number().int(),
  /** Variants in a staged rollout (shadow or share) due an observation on fresh validation runs. */
  observe: z.array(z.object({ rolloutId: z.string(), variantId: z.string(), body: z.string(), replays: z.array(EvolveReplaySchema) })),
})

export type EvolveWork = z.output<typeof EvolveWorkSchema>

/** One reflective mutation (GEPA-style): a whole new body for the skill, and optionally a harness change for a human. */
export const MutationSchema = z.object({
  body: z.string().max(20_000),
  rationale: z.string().min(1).max(1000),
  /** Empty strings when there is none. */
  harness: z.object({
    title: z.string().max(120),
    problem: z.string().max(2000),
    proposal: z.string().max(4000),
  }).strict(),
}).strict()

export type Mutation = z.output<typeof MutationSchema>

/** The mutation's output schema in dsh's JSON Schema subset. */
export const MUTATION_JSON_SCHEMA = {
  type: 'object',
  properties: {
    body: { type: 'string', description: 'The whole revised skill body in Markdown; empty if no revision would help.' },
    rationale: { type: 'string', description: 'One short paragraph: which failures the revision addresses and how.' },
    harness: {
      type: 'object',
      description: 'Only when the failures come from daemon itself (its tools, prompts or sandbox), not from the skill text; all three empty otherwise.',
      properties: {
        title: { type: 'string' },
        problem: { type: 'string', description: 'What fails, citing the failures.' },
        proposal: { type: 'string', description: 'The code or prompt change a person should make.' },
      },
      required: ['title', 'problem', 'proposal'],
      additionalProperties: false,
    },
  },
  required: ['body', 'rationale', 'harness'],
  additionalProperties: false,
} as const

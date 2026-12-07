import { z } from 'zod'

/**
 * The panel: three questions and four header numbers. Healthy states take no space, so
 * `health` lists only problems and `needs` only what waits on the owner.
 */

export const PanelNeedSchema = z.object({
  kind: z.enum(['question', 'approval', 'parked', 'failed', 'pairing', 'incident']),
  /** What to search in "what happened" (a Ticket, question or account id). */
  ref: z.string(),
  title: z.string(),
  detail: z.string(),
  since: z.string(),
})

export const PanelProblemSchema = z.object({
  kind: z.enum(['paused', 'clock', 'adapter', 'outbox', 'budget', 'routine', 'memory', 'learner', 'watch', 'machine']),
  text: z.string(),
})

export const PanelStateSchema = z.object({
  at: z.string(),
  header: z.object({
    /** Messages that reached a person today (local day), and those of them nobody asked for. */
    attention: z.object({ total: z.number().int(), unprompted: z.number().int(), target: z.number().int(), byPurpose: z.record(z.string(), z.number().int()) }),
    spend: z.object({ pct: z.number(), capPct: z.number().nullable() }),
    running: z.number().int(),
    /** Outbox items held by the kill switch, plus `digest` items waiting for the digest. */
    held: z.object({ held: z.number().int(), digest: z.number().int() }),
  }),
  paused: z.boolean(),
  needs: z.array(PanelNeedSchema),
  health: z.array(PanelProblemSchema),
  /** The would-accept review: each rule's week, and what observe mode would have accepted. */
  review: z.object({
    rules: z.array(z.object({ id: z.string(), mode: z.enum(['off', 'observe', 'auto']), candidates: z.number().int(), wouldAccept: z.number().int(), accepted: z.number().int() })),
    wouldAccept: z.array(z.object({ triggerId: z.string(), rules: z.array(z.string()), title: z.string(), quote: z.string(), thread: z.string(), at: z.string() })),
  }),
})

export const PanelTraceStepSchema = z.object({
  at: z.string(),
  kind: z.string(),
  text: z.string(),
})

export const PanelTraceSchema = z.object({
  /** What the query matched, e.g. "Ticket 0190… Compare Postgres hosts"; null when nothing did. */
  matched: z.string().nullable(),
  steps: z.array(PanelTraceStepSchema),
  /** Other items the query could mean (a Person's or Thread's recent Tickets), to search next. */
  related: z.array(z.object({ ref: z.string(), title: z.string() })),
})

export type PanelState = z.output<typeof PanelStateSchema>
export type PanelTrace = z.output<typeof PanelTraceSchema>

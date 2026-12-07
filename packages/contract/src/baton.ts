import { z } from 'zod'

/**
 * What a hands-world worker may propose through the baton RPC. The kernel
 * validates every call against these before storing anything; there is no field through which a
 * worker could set `passes` or touch the contract.
 */

export const BatonProgressSchema = z.object({
  text: z.string().min(1).max(4000),
}).strict()

export const BatonHandoffSchema = z.object({
  status: z.enum(['continue', 'done', 'blocked']),
  summary: z.string().min(1).max(2000),
  evidence: z.array(z.string().min(1).max(1000)).max(20).default([]),
  next: z.array(z.string().min(1).max(500)).max(20).default([]),
  blocker: z.string().min(1).max(1000).optional(),
  /** One concrete question for the person, forwarded unchanged. */
  humanAction: z.string().min(1).max(500).optional(),
  /**
   * With status `blocked`: the one outside action the leg needs approved, e.g.
   * `{ action: 'fetch', target: 'https://example.com/data.csv' }`. A standing order or the reviewer
   * may approve it without asking anyone.
   */
  approval: z.object({ action: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/), target: z.string().min(1).max(300) }).strict().optional(),
  /** Inbox note ids the leg read; only these become seen. */
  inboxSeen: z.array(z.string().min(1).max(64)).max(100).default([]),
  /** Sources the work could not read: named in the result, never treated as empty. */
  unreadable: z.array(z.string().min(1).max(200)).max(20).default([]),
}).strict()

export type BatonHandoff = z.output<typeof BatonHandoffSchema>

/** `baton_flush`: durable facts a leg writes before compaction; the latest one is kept. */
export const BatonFlushSchema = z.object({
  text: z.string().min(1).max(8000),
}).strict()

const ID = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)

/**
 * A campaign's done contract (`contract.json`), proposed by the planner leg and frozen at
 * the checker's sign-off. Every criterion has a check with a threshold: a command judged by code
 * (exit code, optional output text) or a rubric judged by the checker. `covers` names the
 * requester's criteria (0-based) it proves; sign-off needs every one covered.
 */
export const ContractCriterionSchema = z.object({
  id: ID,
  text: z.string().min(3).max(300),
  check: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('command'),
      /** Run with `HANDS_SHELL` in the worktree, in the hands world. */
      command: z.string().min(1).max(1000),
      expectExit: z.number().int().min(0).max(255).default(0),
      /** Text the command's output must contain, if any. */
      expectOutput: z.string().min(1).max(200).optional(),
      timeoutSeconds: z.number().int().positive().max(1800).default(300),
    }).strict(),
    z.object({ kind: z.literal('rubric'), rubric: z.string().min(3).max(1000) }).strict(),
  ]),
  covers: z.array(z.number().int().min(0).max(4)).max(5).default([]),
}).strict()

export const BatonContractSchema = z.object({
  criteria: z.array(ContractCriterionSchema).min(1).max(20),
  /** A setup command each leg runs first, e.g. `pnpm install`. */
  init: z.string().min(1).max(500).optional(),
}).strict()

export type BatonContract = z.output<typeof BatonContractSchema>
export type ContractCriterion = z.output<typeof ContractCriterionSchema>

/** `baton_task_add`: a task for the ledger. There is no `passes` field. */
export const BatonTaskAddSchema = z.object({
  title: z.string().min(3).max(200),
  /** 1 is the most urgent. */
  priority: z.number().int().min(1).max(5).default(3),
  /** Contract criterion ids this task serves. */
  criteria: z.array(ID).max(20).default([]),
}).strict()

/** `baton_task_evidence`: what the worker ran to prove a task; it never marks the task passing. */
export const BatonTaskEvidenceSchema = z.object({
  taskId: z.string().regex(/^t[1-9][0-9]{0,3}$/),
  evidence: z.array(z.string().min(1).max(1000)).min(1).max(10),
}).strict()

export const BatonTaskSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  priority: z.number().int(),
  criteria: z.array(z.string()),
  passes: z.boolean(),
  evidence: z.array(z.string()),
  source: z.enum(['planner', 'worker', 'checker']),
})

/** What the relay renders into a campaign leg's ritual. */
export const CampaignViewSchema = z.object({
  contract: z.object({ rev: z.number().int(), signed: z.boolean(), body: BatonContractSchema }).nullable(),
  tasks: z.array(BatonTaskSchema),
  progressTail: z.array(z.string()),
  lastHandoff: BatonHandoffSchema.nullable(),
  memoryFlush: z.string().nullable(),
})

export type BatonTask = z.output<typeof BatonTaskSchema>
export type CampaignView = z.output<typeof CampaignViewSchema>

/** `baton_read`: everything a leg needs to orient. */
export interface BatonView {
  readonly ticketId: string
  readonly title: string
  readonly scope: string
  readonly criteria: ReadonlyArray<{ readonly text: string, readonly quote: string | null }>
  readonly inbox: ReadonlyArray<{ readonly noteId: string, readonly actor: string, readonly text: string, readonly at: string }>
  readonly progressTail: readonly string[]
  readonly lastHandoff: BatonHandoff | null
  /** The latest `baton_flush` (`memory-flush.md`), if any. */
  readonly memoryFlush: string | null
  /** Campaigns only: the contract (signed or proposed) and the task ledger. */
  readonly contract?: { readonly rev: number, readonly signed: boolean, readonly body: BatonContract } | null
  readonly tasks?: readonly BatonTask[]
}

/**
 * `checker_verdict`: one item per contract criterion. A `pass` needs a reproduction
 * (a command plus a piece of its observed output) that code re-runs in the hands world; a pass
 * that does not reproduce is a fail. On a sign-off, `pass` means the criterion's check is a fair,
 * runnable test of what the requester asked.
 */
export const CheckerVerdictSchema = z.object({
  items: z.array(z.object({
    criterion: ID,
    result: z.enum(['pass', 'fail']),
    evidence: z.string().min(1).max(2000),
    reproduction: z.object({
      command: z.string().min(1).max(1000),
      /** Text its output must contain when code re-runs it; empty means exit code 0 alone. */
      observed: z.string().max(200).default(''),
    }).strict().optional(),
  }).strict()).min(1).max(20),
}).strict()

export type CheckerVerdict = z.output<typeof CheckerVerdictSchema>

/** What a checker run is given: the contract and the narrow facts, never transcripts or progress reasoning. */
export const CheckInputSchema = z.object({
  checkId: z.string(),
  ticketId: z.string(),
  kind: z.enum(['signoff', 'verdict']),
  title: z.string(),
  scope: z.string(),
  requesterCriteria: z.array(z.object({ text: z.string(), quote: z.string().nullable() })),
  contract: z.object({ rev: z.number().int(), sha256: z.string(), body: BatonContractSchema }),
  tasks: z.array(z.object({ taskId: z.string(), title: z.string(), evidence: z.array(z.string()) })),
  /** The leg number the checker's bearer is minted under. */
  bearerLeg: z.number().int(),
})

export type CheckInput = z.output<typeof CheckInputSchema>

/** A code run of a command criterion or a reproduction. */
export const CodeRunSchema = z.object({
  criterion: ID,
  command: z.string(),
  exitCode: z.number().int().nullable(),
  output: z.string().max(16 * 1024),
  timedOut: z.boolean(),
})

export type CodeRun = z.output<typeof CodeRunSchema>

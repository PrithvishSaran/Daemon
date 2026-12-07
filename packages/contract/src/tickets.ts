import { z } from 'zod'

/** Tickets and Mandates as the kernel stores them and the host sees them. */

export const TICKET_CLASSES = ['quick', 'task', 'campaign'] as const
export type TicketClass = typeof TICKET_CLASSES[number]

export const STAGES = ['queued', 'running', 'waiting-person', 'checking', 'parked', 'ready', 'failed', 'stopped'] as const
export type Stage = typeof STAGES[number]

/** Stages in which a Ticket still owns its Threads: follow-ups there go to its inbox (gate rows 3, 4, 6). */
export const LIVE_STAGES: ReadonlySet<Stage> = new Set(['queued', 'running', 'waiting-person', 'checking', 'parked'])

/** A done criterion: `quote` must be the requester's exact words, or the criterion is "(assumed)". */
export const CriterionSchema = z.object({
  text: z.string().min(3).max(200),
  quote: z.string().min(2).max(300).optional(),
}).strict()

export type Criterion = z.infer<typeof CriterionSchema>

/** `tickets.create` from the Desk: the request behind `triggerId` becomes background work. */
export const TicketCreateSchema = z.object({
  triggerId: z.string().min(1),
  class: z.enum(TICKET_CLASSES),
  title: z.string().min(3).max(80),
  scope: z.string().min(10).max(2000),
  criteria: z.array(CriterionSchema).min(1).max(5),
  /** Optional caps; Policy defaults apply when omitted (none by default for weekly-%). */
  budgetPct: z.number().positive().max(100).optional(),
  minutes: z.number().int().positive().max(24 * 60).optional(),
  /**
   * A folder the owner named for the work (absolute path inside a Policy `tickets.attachRoots`
   * root). How the worker uses it is `folderMode`; without one the owner is asked.
   */
  folder: z.string().min(3).max(500).optional(),
  /** `direct`: the worker works in the folder itself; `copy`: on an isolated copy, the result back as a branch or patch. */
  folderMode: z.enum(['direct', 'copy']).optional(),
  /** A machine the owner's Desk named for work with no folder: its legs run there. */
  machine: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  /** Files the owner sent with the request (their saved paths, as the message shows them): the worker finds them in its folder. */
  files: z.array(z.string().min(3).max(500)).min(1).max(10).optional(),
}).strict()

export type TicketCreate = z.input<typeof TicketCreateSchema>

/** `interrupted`: the host restarted under the leg (not a crash); `stalled`: the watchdog cancelled it (counts as one). */
export const LegReportStatusSchema = z.enum(['continue', 'done', 'blocked', 'crashed', 'stopped', 'budget', 'interrupted', 'stalled'])

export const TicketViewSchema = z.object({
  ticketId: z.string(),
  class: z.enum(TICKET_CLASSES),
  title: z.string(),
  stage: z.enum(STAGES),
  /** Why it is parked, failed or stopped; null otherwise. */
  reason: z.string().nullable(),
  threadId: z.string(),
  entryId: z.string(),
  requester: z.object({ kind: z.enum(['person', 'routine', 'rule']), id: z.string() }),
  mandate: z.object({
    strength: z.enum(['explicit', 'inferred', 'standing-order']),
    policyRevision: z.number().int(),
    scope: z.string(),
    egressAllow: z.array(z.string()),
  }),
  contractRev: z.number().int(),
  criteria: z.array(z.object({ text: z.string(), quote: z.string().nullable() })),
  budgetPct: z.number().nullable(),
  minutes: z.number().int().nullable(),
  maxRounds: z.number().int(),
  legs: z.number().int(),
  unseenNotes: z.number().int(),
  lastReport: z.object({ status: LegReportStatusSchema, summary: z.string(), at: z.string() }).nullable(),
  /**
   * `name`: the session folder under the hands `sessions/`; `attached`: the owner's folder; `mode`: how
   * the worker uses it (null until the owner chooses); `delivered`: where a copy's result went.
   */
  workspace: z.object({ name: z.string(), attached: z.string().nullable(), mode: z.enum(['direct', 'copy']).nullable(), delivered: z.string().nullable() }),
  createdAt: z.string(),
})

export type TicketView = z.output<typeof TicketViewSchema>

/** The readable session folder name, e.g. `2026-11-09-fix-the-login-ab12cd` (date, title, end of the id). */
export function workspaceName(ticket: { ticketId: string, title: string, createdAt: string }): string {
  const slug = ticket.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  return [ticket.createdAt.slice(0, 10), slug || 'ticket', ticket.ticketId.replaceAll('-', '').slice(-6)].join('-')
}

/** The branch an attached git folder receives a Ticket's result on. */
export function resultBranch(ticketId: string): string {
  return `daemon/${ticketId.replaceAll('-', '').slice(-6)}`
}

/** A note waiting in a Ticket's inbox for its next leg. */
export const InboxNoteSchema = z.object({
  noteId: z.string(),
  actor: z.string(),
  text: z.string(),
  at: z.string(),
})

export type InboxNote = z.output<typeof InboxNoteSchema>

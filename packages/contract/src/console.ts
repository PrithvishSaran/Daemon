import { z } from 'zod'
import { PanelNeedSchema, PanelProblemSchema, PanelStateSchema } from './panel.ts'
import { STAGES, TICKET_CLASSES } from './tickets.ts'

/**
 * The daemon app's Inbox, Automations and Activity pages: one read of what waits on the owner,
 * what runs on its own, and what daemon did, computed in the kernel where the data lives.
 */

const ButtonSchema = z.object({ id: z.string(), label: z.string() })

/** A message to the owner whose buttons nobody has pressed yet (an open question, a card, a proposal). */
export const ConsoleCardSchema = z.object({
  itemId: z.string(),
  threadId: z.string(),
  purpose: z.string(),
  text: z.string(),
  buttons: z.array(ButtonSchema),
  at: z.string(),
})

export const ConsoleBoardSchema = z.object({
  at: z.string(),
  inbox: z.object({
    cards: z.array(ConsoleCardSchema),
    needs: z.array(PanelNeedSchema),
    health: z.array(PanelProblemSchema),
    paused: z.boolean(),
  }),
  automations: z.object({
    routines: z.array(z.object({
      id: z.string(),
      title: z.string(),
      /** `on`, `off` (the owner switched it off) or `not loaded` (its file is gone or broken). */
      state: z.enum(['on', 'off', 'not loaded']),
      timing: z.string(),
      last: z.object({ at: z.string(), status: z.string(), ticketId: z.string().nullable() }).nullable(),
    })),
    brokenRoutines: z.array(z.object({ id: z.string(), message: z.string() })),
    watches: z.array(z.object({
      id: z.string(),
      title: z.string(),
      state: z.string(),
      on: z.boolean(),
      builtIn: z.boolean(),
      timing: z.string(),
      detail: z.string().nullable(),
      lastRunAt: z.string().nullable(),
    })),
    incidents: z.array(z.object({ id: z.string(), watchId: z.string(), openedAt: z.string(), closedAt: z.string().nullable(), ticketId: z.string().nullable() })),
    houseRules: z.array(z.object({ id: z.string(), name: z.string(), text: z.string(), status: z.string(), updatedAt: z.string() })),
  }),
  activity: z.object({
    /** The panel's four numbers: messages today, spend today, running work, held messages. */
    header: PanelStateSchema.shape.header,
    tickets: z.array(z.object({
      ticketId: z.string(),
      title: z.string(),
      class: z.enum(TICKET_CLASSES),
      stage: z.enum(STAGES),
      reason: z.string().nullable(),
      requester: z.string(),
      legs: z.number().int(),
      createdAt: z.string(),
      lastReport: z.object({ status: z.string(), summary: z.string(), at: z.string() }).nullable(),
    })),
    /** Model use per day, newest first, as a share of the weekly quota. */
    usage: z.array(z.object({ day: z.string(), pct: z.number(), requests: z.number().int(), byRole: z.record(z.string(), z.number()) })),
    scorecard: z.string(),
  }),
})

export type ConsoleBoard = z.output<typeof ConsoleBoardSchema>

/** The Learning page: every loop that changes daemon, read from its own records. */
export const ConsoleLearningSchema = z.object({
  at: z.string(),
  /** Learning about the owner, in the background (memory Level 1). */
  memory: z.object({
    enabled: z.boolean(),
    total: z.number().int(),
    byKind: z.record(z.string(), z.number().int()),
    facts: z.array(z.object({ id: z.string(), kind: z.string(), origin: z.string(), text: z.string(), at: z.string() })),
    runs: z.array(z.object({ kind: z.string(), at: z.string(), outcome: z.string(), accepted: z.number().int(), rejected: z.number().int() })),
  }),
  /** The short loop: lesson cards from corrections and the house rules they became. */
  short: z.object({
    enabled: z.boolean(),
    cards: z.array(z.object({ id: z.string(), origin: z.string(), state: z.string(), text: z.string(), at: z.string() })),
    rules: z.array(z.object({ id: z.string(), name: z.string(), text: z.string(), status: z.string(), updatedAt: z.string(), good: z.number().int(), harm: z.number().int() })),
  }),
  /** The nightly learner: corrections and episodes become lessons that replays must prove. */
  nightly: z.object({
    enabled: z.boolean(),
    mode: z.string(),
    at: z.string(),
    lastRun: z.object({ day: z.string(), state: z.string(), edits: z.number().int(), endedAt: z.string().nullable() }).nullable(),
    episodes: z.number().int(),
    candidates: z.record(z.string(), z.number().int()),
    skills: z.array(z.object({ name: z.string(), description: z.string(), status: z.string(), helpful: z.number().int(), harmful: z.number().int(), updatedAt: z.string() })),
  }),
  /** What daemon measured about each machine it works on: tools, commands, limits seen. */
  sites: z.array(z.object({
    name: z.string(),
    kind: z.string(),
    facts: z.number().int(),
    commands: z.array(z.string()),
    limits: z.array(z.object({ key: z.string(), text: z.string(), seen: z.number().int() })),
  })),
  evolve: z.object({ enabled: z.boolean(), rounds: z.number().int(), lastRoundAt: z.string().nullable() }),
})

export type ConsoleLearning = z.output<typeof ConsoleLearningSchema>

const RunSchema = z.object({
  ticketId: z.string(),
  title: z.string(),
  class: z.enum(TICKET_CLASSES),
  stage: z.enum(STAGES),
  reason: z.string().nullable(),
  /** The machine the work runs on. */
  site: z.string(),
  createdAt: z.string(),
  legs: z.number().int(),
  leg: z.object({ number: z.number().int(), startedAt: z.string(), endedAt: z.string().nullable() }).nullable(),
  /** The worker's own words while it works (`baton_progress`), newest last. */
  progress: z.array(z.object({ text: z.string(), at: z.string() })),
  lastReport: z.object({ status: z.string(), summary: z.string(), at: z.string() }).nullable(),
  /** Its work folder is on this machine, so the app can download it. */
  files: z.boolean(),
})

/** The Runs page: what runs now, what finished lately, and daemon's latest recorded actions. */
export const ConsoleRunsSchema = z.object({
  at: z.string(),
  live: z.array(RunSchema),
  recent: z.array(RunSchema),
  events: z.array(z.object({ at: z.string(), kind: z.string(), actor: z.string(), text: z.string() })),
})

export type ConsoleRuns = z.output<typeof ConsoleRunsSchema>

/** Settings > Daemon > Machines and folders: where daemon can work, and on whose files. */
export const ConsoleMachinesSchema = z.object({
  at: z.string(),
  machines: z.array(z.object({
    name: z.string(),
    /** The machine daemon itself runs on (the brain). */
    local: z.boolean(),
    platform: z.string().nullable(),
    linked: z.boolean(),
    /** In words: "this machine", "linked", "offline since 14:02 (asleep)", "not paired". */
    state: z.string(),
    /** Why its worker principal's audit fails; null when it passes or is not known. */
    audit: z.string().nullable(),
    folders: z.array(z.object({ name: z.string(), path: z.string(), access: z.enum(['read', 'write']) })),
  })),
  /** Folders on this machine work may name by path (Policy `tickets.attachRoots` that exist here). */
  roots: z.array(z.string()),
  /** How long files sent in chat or uploaded in the app are kept for work. */
  keptDays: z.number().int(),
})

export type ConsoleMachines = z.output<typeof ConsoleMachinesSchema>

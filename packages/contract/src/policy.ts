import { z } from 'zod'
import { RouterPolicySchema } from './router.ts'

/**
 * The Policy document: every tunable lives here, so tuning never needs a code change.
 * Stored as immutable, numbered revisions; the kernel validates every revision against this schema.
 */

/** Published credits per million tokens. */
export const ModelPriceSchema = z.object({
  uncached: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
}).strict()

export const RouteSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
}).strict()

export const ROLES = ['desk', 'router', 'worker', 'checker', 'memory', 'learner'] as const
export type Role = typeof ROLES[number]

/** A role uses the `default` route, the `demanding` route, or its own explicit route. */
const RouteRefSchema = z.union([z.literal('default'), z.literal('demanding'), RouteSchema])

/** A cap in weekly-% of the subscription allowance; `null` means no cap (owner). */
const CapSchema = z.number().positive().max(100).nullable()

/** Gate cells the owner may configure; everything else is fixed code. */
const ConfigurableGateResult = z.enum(['inferred', 'ignore'])

/**
 * Gateway and attention settings (04). Every field has a default, so revisions written
 * before this section existed still parse.
 */
export const GatewayPolicySchema = z.object({
  /** Word cap per outbound purpose. `ackWork` is the ack cap for task and campaign Tickets. */
  wordCaps: z.object({
    ack: z.number().int().positive().default(60),
    ackWork: z.number().int().positive().default(90),
    answer: z.number().int().positive().default(150),
    result: z.number().int().positive().default(150),
    question: z.number().int().positive().default(80),
    alert: z.number().int().positive().default(60),
    digest: z.number().int().positive().default(250),
    pairing: z.number().int().positive().default(60),
  }).strict().prefault({}),
  gate: z.object({
    /** Row 5: owner or trusted, not addressing the agent, no live Ticket. */
    ownerNotAddressed: ConfigurableGateResult.default('inferred'),
    /** Row 7: a `known` sender on a Thread with no live Ticket. */
    knownNoTicket: ConfigurableGateResult.default('ignore'),
    /** Row 13: a webhook source per hook id; a hook not listed is `inferred`. */
    webhooks: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), ConfigurableGateResult).default({}),
  }).strict().prefault({}),
  /** Bot accounts (`platform:userId`) allowed to reach the gate as `bot-listed` (row 8). */
  listedBots: z.array(z.string().min(1)).default([]),
  /** More inbound messages per minute than this from one account throttles it to one Trigger a minute. */
  floodPerMinute: z.number().int().positive().default(20),
  pairing: z.object({
    codeTtlMinutes: z.number().int().positive().default(60),
    maxCodesPerDay: z.number().int().positive().default(3),
  }).strict().prefault({}),
  desk: z.object({
    /** `burst`: a fresh session per conversation burst; `persistent`: one session per Desk key. */
    mode: z.enum(['burst', 'persistent']).default('burst'),
    /** A burst ends when the last message is older than this. */
    idleMinutes: z.number().int().positive().default(30),
    /** …or when the session already holds this many messages. */
    maxMessages: z.number().int().positive().default(40),
  }).strict().prefault({}),
  edits: z.object({
    /** Checkouts the owner's Desk may propose edits to (absolute paths); nothing else is editable. */
    editableRepos: z.array(z.string().min(3)).default([]),
  }).strict().prefault({}),
  answerers: z.object({
    /** An approval nobody answers within this time resolves `unavailable`: the action does not run. */
    approvalTimeoutSeconds: z.number().int().min(5).default(300),
    questionTimeoutSeconds: z.number().int().min(5).default(900),
  }).strict().prefault({}),
  host: z.object({
    /** A claimed Trigger not marked delivered within this time is offered again. */
    claimLeaseSeconds: z.number().int().positive().default(120),
    /** The host counts as down when it has not sent a heartbeat for this long (it beats every 2 s). */
    silentAfterSeconds: z.number().int().positive().default(6),
    /**
     * While the host is down, an explicit message waiting this long gets the restart ack.
     * With `silentAfterSeconds` this bounds the ack after a host death to about 7 s (the test allows 10 s).
     */
    restartAckAfterSeconds: z.number().int().positive().default(3),
    /** The answer time promised in the restart ack. */
    restartEtaMinutes: z.number().int().positive().default(3),
  }).strict().prefault({}),
  attention: z.object({
    /** Messages a day the owner should get unprompted; the panel's first number is measured against it. */
    ownerDailyTarget: z.number().int().positive().default(15),
  }).strict().prefault({}),
  digest: z.object({
    /** Local time (the machine's zone, as quiet hours) of each Person's daily digest (owner). */
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('08:30'),
    /** Item lines listed per digest; the rest wait for the next one. Each line is cut to `lineWords`. */
    maxItems: z.number().int().positive().max(20).default(8),
    lineWords: z.number().int().positive().max(100).default(28),
  }).strict().prefault({}),
  outbox: z.object({
    initialBackoffMs: z.number().int().positive().default(5_000),
    maxBackoffMs: z.number().int().positive().default(300_000),
    maxAttempts: z.number().int().positive().default(5),
    /** A message caught mid-send is redelivered (labelled) only within this many hours. */
    recoveryMaxAgeHours: z.number().positive().default(24),
  }).strict().prefault({}),
}).strict()

/**
 * Ticket and relay settings (05). Every field has a default, so earlier revisions parse.
 */
export const TicketsPolicySchema = z.object({
  /** Wall-time default per Ticket when the request names none. */
  quickMinutes: z.number().int().positive().default(15),
  taskMinutes: z.number().int().positive().default(60),
  /** A `task` Ticket's round cap (dsh Goal round driver equivalent). */
  taskMaxRounds: z.number().int().positive().max(50).default(8),
  /**
   * A `task` that hands off `continue` at its round cap, or after `resetAfterCompactions`
   * compactions in one leg, becomes a `campaign` instead of parking.
   */
  upgradeTasks: z.boolean().default(true),
  /** Consecutive crashed legs before the Ticket fails and the owner gets one alert. */
  maxRestarts: z.number().int().positive().default(3),
  /** Contract revisions a requester can make per Ticket. */
  maxContractRevs: z.number().int().positive().default(5),
  /** How many of the requester's recent messages on the Thread a criterion's quote may come from. */
  quoteLookback: z.number().int().positive().default(20),
  /**
   * Folders the owner may attach to a Ticket (`ticket_create` `folder`): the folder must lie inside
   * one of these roots. Empty: attaching is off. The worker only ever works on a copy.
   */
  attachRoots: z.array(z.string().min(3)).default([]),
  /** Largest non-git folder copied in for a Ticket, in MB. */
  attachMaxMb: z.number().int().positive().max(10_000).default(500),
  /** Worker sessions at once. */
  maxLegs: z.number().int().positive().max(8).default(2),
  /** Hosts a worker may reach through the egress proxy unless a Mandate narrows it. */
  egressAllow: z.array(z.string().min(1)).default(['registry.npmjs.org', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'pypi.org', 'files.pythonhosted.org']),
  /** Slots kept free for explicit `quick`/`task` requests on top of `maxLegs`. */
  reservedSlots: z.number().int().min(0).max(4).default(1),
  /** Campaigns: leg cap, wall time per leg, pause between legs. */
  campaignMaxLegs: z.number().int().positive().max(500).default(50),
  legMinutes: z.number().int().positive().max(24 * 60).default(45),
  cooldownSeconds: z.number().int().min(0).max(3600).default(0),
  /** Campaign legs in a row that leave the work folder exactly as they found it before the Ticket parks. */
  idleLegs: z.number().int().min(1).max(50).default(3),
  /** Reasoning effort of worker legs and checker sessions (checker high, workers medium). */
  workerEffort: z.enum(['low', 'medium', 'high', 'xhigh']).default('medium'),
  checker: z.object({
    effort: z.enum(['low', 'medium', 'high', 'xhigh']).default('high'),
    /** Every Nth passed campaign gets a digest line asking the owner to glance at it. */
    spotAuditEvery: z.number().int().positive().default(10),
    /** Failed checks on one criterion with no new commit between them before the Ticket parks. */
    maxFailsPerCriterion: z.number().int().min(2).default(2),
  }).strict().prefault({}),
  /** Watchdog: no ACP activity and no second signal for this long is a stall. */
  stallSeconds: z.number().int().positive().default(600),
  /** How long a Ticket's question to a person stays open; unanswered, the Ticket stays waiting. */
  questionHours: z.number().int().positive().max(24).default(24),
  /** Context keeper: after this many compactions in one leg, the leg hands off. */
  resetAfterCompactions: z.number().int().positive().default(2),
}).strict()

const Effort = z.enum(['low', 'medium', 'high', 'xhigh'])

/**
 * Memory Level 1: reasoning memory on the owner's selected model, as dsh subagents.
 * On by default (owner: learning about the user always runs in the background); `/memory off`
 * stops it. Its daily budget is `caps.memoryDailyPct`.
 */
export const MemoryPolicySchema = z.object({
  level1: z.object({
    enabled: z.boolean().default(true),
    /** Reasoning effort per run. */
    effort: z.object({
      derive: Effort.default('low'),
      ask: Effort.default('low'),
      dream: Effort.default('medium'),
    }).strict().prefault({}),
    /** The deriver runs once the Desk has been idle this long after a turn… */
    idleSeconds: z.number().int().positive().default(120),
    /** …and at least this many eligible messages were captured since its last run. */
    minMessages: z.number().int().positive().default(10),
    /** Local time of the nightly sweep and dream. */
    nightlyAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('03:30'),
    /** Batches in a row the validator rejects most of before Level 1 pauses itself. */
    maxBadBatches: z.number().int().positive().default(3),
  }).strict().prefault({}),
}).strict()

/**
 * The learner: opt-in, like memory Level 1, because Consolidate spends the allowance on
 * its own every night; its daily budget is `caps.learningDailyPct`.
 */
export const LearnerPolicySchema = z.object({
  enabled: z.boolean().default(false),
  /**
   * How hard the nightly loop works (`learning-mode.ts`): `low`, `efficient` and `high` set the
   * daily budget and the knobs below; `custom` uses the knobs and `caps.learningDailyPct` as written.
   * A weekly-% cap refuses any call it cannot price (no quota scale yet, or a model with no
   * subscription price), so `custom` stays the default and its knobs default to `efficient`'s counts:
   * a night stays small whatever the model is billed by.
   */
  mode: z.enum(['low', 'efficient', 'high', 'custom']).default('custom'),
  /** Retention replays per night (custom mode). */
  retentionPerNight: z.number().int().min(0).max(50).default(3),
  /** Local time of the nightly Consolidate. */
  consolidateAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('02:30'),
  /** Runs per arm per replay (at least three). */
  seeds: z.number().int().min(1).max(10).default(3),
  /** Share of replays held out in `learn/eval/`, never used to admit. */
  holdoutShare: z.number().min(0).max(0.5).default(0.2),
  /** Where held-out replays go; null is `<OS_HOME>/learn/eval`. `install-eval.ps1` moves it under its own account. */
  evalDir: z.string().min(3).nullable().default(null),
  /** Library operations per night. */
  editBudget: z.number().int().min(0).default(3),
  /** A rejected lesson is not proposed again for this long. */
  rejectDays: z.number().int().positive().default(30),
  /** In-scope replays a candidate needs before it can be admitted. */
  minReplays: z.number().int().positive().default(2),
  /** A skill nobody loaded for this long is archived (never deleted). */
  archiveDays: z.number().int().positive().default(30),
  /** Wall time of one replay arm. */
  replayMinutes: z.number().int().positive().max(120).default(15),
  /** Fallback capture triggers: finished Tickets with no capture. */
  fallbackTickets: z.number().int().positive().default(10),
  /** A finished Ticket with at least this many tool calls and no loaded skill is a capture trigger. */
  multiStepCalls: z.number().int().positive().default(8),
  effort: Effort.default('medium'),
  /**
   * The short loop's Ask lane: owner corrections become lesson cards and house rules on
   * probation. Independent of `enabled`, which governs the nightly loop.
   */
  short: z.object({
    enabled: z.boolean().default(true),
    cardsPerDay: z.number().int().min(0).max(20).default(3),
    maxRuleChars: z.number().int().min(40).max(2000).default(400),
    maxTrial: z.number().int().min(1).max(50).default(10),
    trialExposures: z.number().int().positive().default(5),
    trialDays: z.number().int().positive().default(30),
    correctionHours: z.number().int().positive().default(48),
    offerAgentLessons: z.boolean().default(true),
    reactions: z.boolean().default(true),
  }).strict().prefault({}),
}).strict()

/**
 * Evolve: off, and closed by a data gate until learning has run long enough
 * that its retention curve means something.
 */
export const EvolvePolicySchema = z.object({
  enabled: z.boolean().default(false),
  /** Weeks of Consolidate nights with retention runs before Evolve may start. */
  minLearningWeeks: z.number().int().positive().default(4),
  /** A validation score this much above the hidden holdout's stops the search (G5). */
  maxGap: z.number().positive().max(1).default(0.1),
  /** Rounds in a row the gap may widen before the search stops early. */
  gapRisingRounds: z.number().int().positive().default(3),
  /** Rollout shares after shadow: a share of new sessions, then all. */
  rolloutShares: z.array(z.number().gt(0).max(1)).min(1).default([0.1, 0.5, 1]),
  minDaysPerStage: z.number().positive().default(2),
  /** A live score this much below the baseline rolls the variant back. */
  rollbackDrop: z.number().positive().max(1).default(0.1),
  /** Runs per replay when scoring a variant (validation and hidden holdout). */
  seeds: z.number().int().min(1).max(10).default(2),
  /** Search rounds (one mutation and its evaluation) per night, after Consolidate. */
  roundsPerNight: z.number().int().min(1).max(5).default(1),
  /** Validation replays per rollout observation. */
  observeReplays: z.number().int().min(1).max(10).default(3),
  /** The longest skill body a variant may have (G6). */
  maxBodyChars: z.number().int().min(200).max(20_000).default(8000),
  /** The daemon repository harness-change proposals are drafted in as `evolve/<id>` branches; null records them only. */
  harnessRepo: z.string().min(3).nullable().default(null),
}).strict()

/**
 * Field notes: typed facts about this machine and each site, measured by code with an
 * expiry. Every field has a default, so earlier revisions parse.
 */
export const SitesPolicySchema = z.object({
  notes: z.boolean().default(true),
  /** Extra tool names the machine probe looks for, beside the built-in list. */
  tools: z.array(z.string().regex(/^[a-z0-9][a-z0-9._+-]{0,31}$/)).max(40).default([]),
  /** Time a leg's start may spend refreshing expired facts; past it the leg starts with them marked stale. */
  probeSeconds: z.number().int().positive().max(30).default(3),
  /** Different legs that must show a limit before it becomes a fact. */
  limitAfter: z.number().int().positive().default(2),
  layoutTtlDays: z.number().int().positive().default(14),
  commandTtlDays: z.number().int().positive().default(30),
  /** Per site: standing folder mode, extra fetch hosts, self-work. */
  list: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), z.object({
    folderMode: z.enum(['direct', 'copy']).optional(),
    egressAllow: z.array(z.string().min(1)).max(20).optional(),
    selfWork: z.boolean().optional(),
  }).strict()).default({}),
}).strict()

/** Watches: checks run by code on the kernel clock. */
export const WatchesPolicySchema = z.object({
  enabled: z.boolean().default(true),
  minEveryMinutes: z.number().int().min(1).default(5),
  flapPerDay: z.number().int().min(1).default(4),
  unknownAfter: z.number().int().min(1).default(3),
  selfMinGb: z.number().positive().default(5),
  /** The `host` self-watch fails at this many host restarts in 24 hours. */
  hostRestartsPerDay: z.number().int().min(1).default(5),
}).strict()

/** The link between the brain and its sites. */
export const LinkPolicySchema = z.object({
  heartbeatSeconds: z.number().int().min(5).max(120).default(15),
  /** A site that sent nothing for this long is gone; a sleeping laptop sends no goodbye. */
  offlineAfterSeconds: z.number().int().min(15).max(600).default(45),
  /** One digest line for a site that stays away this long with work waiting. */
  tellAfterHours: z.number().int().min(1).default(24),
  maxSkewSeconds: z.number().int().min(10).default(120),
  /** The largest leg log pulled to the brain for Capture. */
  logMaxMb: z.number().int().min(1).max(500).default(20),
  pairMinutes: z.number().int().min(1).max(60).default(10),
  pairAttempts: z.number().int().min(1).max(20).default(5),
}).strict()

/** This install's own hands world. */
export const HandsPolicySchema = z.object({
  /**
   * Whether Tickets on this machine wait (`site-audit`) until the worker principal is installed and
   * its audit passes. Unset: yes on Linux, where the brain faces the internet; no elsewhere.
   */
  requireAudit: z.boolean().optional(),
}).strict()

/** Backups as a kernel job. */
export const BackupPolicySchema = z.object({
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('04:30'),
  /** A second drive or synced folder; null keeps local copies only. */
  mirror: z.string().min(3).nullable().default(null),
  sessions: z.boolean().default(false),
}).strict()

/** Work on daemon itself: paths flagged when a self-work branch changes them. */
export const SelfWorkPolicySchema = z.object({
  sensitivePaths: z.array(z.string().min(1)).default([
    'kernel/src/gateway/triggers.ts', 'kernel/src/learner/g1.ts', 'packages/contract/src/trust.ts', 'kernel/migrations/', 'hands-daemon/scripts/', 'hands-daemon/src/boot-audit.ts',
  ]),
}).strict()

/** The weekly report: one digest line in the first digest of each week. */
export const ReportPolicySchema = z.object({
  weekly: z.boolean().default(true),
}).strict()

/** Standing answers: identical answers to one keyed question before "Always" is offered. */
export const StandingPolicySchema = z.object({
  offerAfter: z.number().int().min(2).max(20).default(3),
}).strict()

/** The brief: what every fresh worker session is told, rendered by code. */
export const BriefPolicySchema = z.object({
  /** Total size: up to 400 for the site sheet and the rest for house rules (about 4 characters a token). */
  maxTokens: z.number().int().min(200).max(4000).default(900),
}).strict()

export const PolicySchema = z.object({
  models: z.record(z.string().min(1), ModelPriceSchema),
  routes: z.object({
    default: RouteSchema,
    demanding: RouteSchema,
    roles: z.partialRecord(z.enum(ROLES), RouteRefSchema),
  }).strict(),
  caps: z.object({
    dailyGlobalPct: CapSchema,
    perTicketPct: CapSchema,
    learningDailyPct: CapSchema,
    memoryDailyPct: CapSchema,
  }).strict(),
  quota: z.object({
    /** Weekly window as a share of the 5-hour window (0.154–0.161 measured). */
    weeklyPerPrimary: z.number().positive().max(1),
    conservativeWindowDays: z.number().int().positive(),
    ownScaleDriftPct: z.number().positive(),
    ownScaleMinDays: z.number().int().positive(),
    health: z.object({
      maxWapePct: z.number().positive(),
      maxAbsSignedErrorPct: z.number().positive(),
      maxUnderPredictedShare: z.number().min(0).max(1),
    }).strict(),
  }).strict(),
  gateway: GatewayPolicySchema.prefault({}),
  tickets: TicketsPolicySchema.prefault({}),
  memory: MemoryPolicySchema.prefault({}),
  router: RouterPolicySchema.prefault({}),
  learner: LearnerPolicySchema.prefault({}),
  evolve: EvolvePolicySchema.prefault({}),
  sites: SitesPolicySchema.prefault({}),
  brief: BriefPolicySchema.prefault({}),
  standing: StandingPolicySchema.prefault({}),
  report: ReportPolicySchema.prefault({}),
  watches: WatchesPolicySchema.prefault({}),
  backup: BackupPolicySchema.prefault({}),
  selfWork: SelfWorkPolicySchema.prefault({}),
  link: LinkPolicySchema.prefault({}),
  hands: HandsPolicySchema.prefault({}),
}).strict()

export type Policy = z.infer<typeof PolicySchema>
export type MemoryPolicy = z.infer<typeof MemoryPolicySchema>
export type GatewayPolicy = z.infer<typeof GatewayPolicySchema>
export type TicketsPolicy = z.infer<typeof TicketsPolicySchema>
export type LearnerPolicy = z.infer<typeof LearnerPolicySchema>
export type EvolvePolicy = z.infer<typeof EvolvePolicySchema>
export type SitesPolicy = z.infer<typeof SitesPolicySchema>
export type LinkPolicy = z.infer<typeof LinkPolicySchema>
export type HandsPolicy = z.infer<typeof HandsPolicySchema>
export type Route = z.infer<typeof RouteSchema>
export type ModelPrice = z.infer<typeof ModelPriceSchema>

export function resolveRoute(policy: Policy, role: Role): Route {
  const ref = policy.routes.roles[role] ?? 'default'
  if (ref === 'default') return policy.routes.default
  if (ref === 'demanding') return policy.routes.demanding
  return ref
}

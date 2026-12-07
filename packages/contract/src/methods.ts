import { z } from 'zod'
import { EgressTripwireSchema } from './hands.ts'
import { ConversationKindSchema, OutboxDraftSchema, QuestionAskSchema, QuestionStatusSchema, ReceivedFileSchema } from './gateway.ts'
import { ConclusionBatchSchema, DreamBatchSchema } from './memory.ts'
import { CampaignViewSchema, CheckInputSchema, CheckerVerdictSchema, CodeRunSchema } from './baton.ts'
import { PanelStateSchema, PanelTraceSchema } from './panel.ts'
import { ConsoleBoardSchema, ConsoleLearningSchema, ConsoleMachinesSchema, ConsoleRunsSchema } from './console.ts'
import { PlatformChangeSchema, PlatformsViewSchema } from './platforms.ts'
import { EpisodeSchema, ORIGIN_CLASSES } from './learner.ts'
import { EvolveWorkSchema } from './evolve.ts'
import { PolicySchema, ROLES } from './policy.ts'
import { LegObservationSchema, SiteLayoutSchema, ToolsProbeSchema } from './sites.ts'
import { CandidateCardSchema, DecisionItemSchema, DecisionResultSchema } from './router.ts'
import { InboxNoteSchema, LegReportStatusSchema, STAGES, TicketCreateSchema, TicketViewSchema } from './tickets.ts'

/** Where hands work for a machine goes: this install's own, or a linked site's forwarders and hands root. */
const WhereSchema = z.object({
  site: z.string(), platform: z.string(), local: z.boolean(), linked: z.boolean(),
  remote: z.object({ handsRoot: z.string(), forwarders: z.object({ broker: z.string(), baton: z.string(), proxy: z.string() }) }).nullable(),
})

const ArmSkillSchema = z.object({ name: z.string(), description: z.string(), body: z.string() })
const ReplayCheckSchema = z.object({ id: z.string(), command: z.string(), expectExit: z.number().int(), expectOutput: z.string().optional(), timeoutSeconds: z.number().int() })

/** Consolidate's work list for the host. */
export const ConsolidateWorkSchema = z.object({
  runId: z.string(), seeds: z.number().int(), effort: z.enum(['low', 'medium', 'high', 'xhigh']), minutes: z.number().int(),
  candidates: z.array(z.object({
    candidateId: z.string(), skill: z.string(), withSkill: ArmSkillSchema, withoutSkill: ArmSkillSchema.nullable(),
    replays: z.array(z.object({
      replayId: z.string(), request: z.string(), repoPath: z.string(), baseCommit: z.string(), checks: z.array(ReplayCheckSchema),
      runs: z.object({ with: z.number().int(), without: z.number().int() }),
    })),
  })),
  /** Older replays due their weekly run on the current library. */
  retention: z.array(z.object({ replayId: z.string(), request: z.string(), repoPath: z.string(), baseCommit: z.string(), checks: z.array(ReplayCheckSchema) })),
})

/** Every kernel RPC method: its params (validated by the kernel) and its result. */

const Empty = z.object({}).strict()

export const KernelHealthSchema = z.object({
  ok: z.boolean(),
  pid: z.number().int(),
  startedAt: z.string(),
  schemaVersion: z.number().int(),
  storageWritable: z.boolean(),
  clockLastTickAt: z.string().nullable(),
})

export const LedgerAppendSchema = z.object({
  kind: z.string().regex(/^[a-z]+(\.[a-z-]+)*$/).max(64),
  actor: z.string().min(1).max(64),
  subject: z.string().max(128).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
}).strict()

export const PolicyRevisionSchema = z.object({
  revision: z.number().int().positive(),
  author: z.string(),
  reason: z.string(),
  createdAt: z.string(),
  policy: PolicySchema,
})

export const QuotaScaleSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** `null` is the pooled scale across models. */
  model: z.string().min(1).nullable(),
  /** Primary-% of the 5-hour window per credit. */
  scale: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  primaryPct: z.number().nonnegative(),
}).strict()

/** An explicit Trigger as the host receives it: everything a Desk needs, nothing platform-specific. */
export const HostTriggerSchema = z.object({
  triggerId: z.string(),
  envelopeId: z.string(),
  threadId: z.string(),
  platform: z.string(),
  conversationKind: ConversationKindSchema,
  accountId: z.string(),
  personId: z.string().nullable(),
  senderClass: z.enum(['owner', 'trusted']),
  receivedAt: z.string(),
  text: z.string(),
  quoted: z.array(z.object({ text: z.string(), author: z.string().optional() })),
  command: z.object({ name: z.string(), args: z.string() }).nullable(),
  /** Files sent with the message (`path` where saved): the Desk hands them to work with `ticket_create` `files`. */
  files: z.array(ReceivedFileSchema).default([]),
})

export type HostTrigger = z.output<typeof HostTriggerSchema>

/** Which dsh session a Trigger goes to; decided by the kernel from Policy. */
export const DeskRouteSchema = z.object({
  deskKey: z.string(),
  sessionId: z.string(),
  rotation: z.number().int().positive(),
  /** True when this message starts a new session (first message, idle, full, or after /new). */
  fresh: z.boolean(),
})

export type DeskRoute = z.output<typeof DeskRouteSchema>

export const methods = {
  'host.heartbeat': { params: Empty, result: z.object({ ok: z.literal(true) }) },
  'triggers.claim': {
    params: z.object({ max: z.number().int().positive().max(50) }).strict(),
    result: z.object({ triggers: z.array(HostTriggerSchema) }),
  },
  'triggers.delivered': {
    params: z.object({ triggerId: z.string().min(1) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'gateway.enqueue': { params: OutboxDraftSchema, result: z.object({ itemId: z.string() }) },
  'desk.route': {
    params: z.object({ triggerId: z.string().min(1) }).strict(),
    result: DeskRouteSchema,
  },
  'desk.rotate': {
    params: z.object({ triggerId: z.string().min(1) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'book.note': {
    params: z.object({ triggerId: z.string().min(1), entryId: z.string().regex(/^b_[0-9a-f]{12}$/), text: z.string().min(1).max(2000) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'book.close': {
    params: z.object({ triggerId: z.string().min(1), entryId: z.string().regex(/^b_[0-9a-f]{12}$/), note: z.string().min(1).max(2000).optional() }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'memory.remember': {
    params: z.object({ triggerId: z.string().min(1), text: z.string().min(3).max(500) }).strict(),
    result: z.object({ factId: z.string() }),
  },
  /** One message of the owner's app chat, for memory. `seq` is the session event's, so a replay is a no-op. */
  'memory.captureApp': {
    params: z.object({ sessionId: z.string().min(1).max(200), seq: z.number().int().nonnegative(), role: z.enum(['person', 'agent']), text: z.string().min(1).max(8000) }).strict(),
    result: z.object({ captured: z.boolean(), personId: z.string().nullable() }),
  },
  'memory.deriveBatch': {
    params: z.object({ personId: z.string().min(1), max: z.number().int().positive().max(200) }).strict(),
    result: z.object({
      personId: z.string(),
      messages: z.array(z.object({ id: z.string(), role: z.enum(['person', 'agent']), at: z.string(), text: z.string() })),
      facts: z.array(z.object({ id: z.string(), kind: z.string(), text: z.string() })),
      upTo: z.number().int(),
      pending: z.number().int(),
      paused: z.boolean(),
    }),
  },
  'memory.applyDerived': {
    params: z.object({ personId: z.string().min(1), upTo: z.number().int().positive(), batch: ConclusionBatchSchema }).strict(),
    result: z.object({ accepted: z.number().int(), rejected: z.number().int(), superseded: z.number().int(), outcome: z.enum(['ok', 'bad']), paused: z.boolean() }),
  },
  'memory.dreamInput': {
    params: z.object({ personId: z.string().min(1) }).strict(),
    result: z.object({
      personId: z.string(),
      due: z.boolean(),
      facts: z.array(z.object({ id: z.string(), kind: z.string(), text: z.string(), at: z.string() })),
      card: z.array(z.object({ text: z.string(), factIds: z.array(z.string()) })),
      cardRoom: z.number().int(),
    }),
  },
  'memory.applyDream': {
    params: z.object({ personId: z.string().min(1), batch: DreamBatchSchema }).strict(),
    result: z.object({ superseded: z.number().int(), inductive: z.number().int(), cardLines: z.number().int(), rejected: z.number().int(), outcome: z.enum(['ok', 'bad']) }),
  },
  'memory.fallback': {
    params: z.object({ personId: z.string().min(1), kind: z.enum(['derive', 'dream', 'ask']), reason: z.string().min(1).max(2000) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'edits.propose': {
    params: z.object({
      triggerId: z.string().min(1), repo: z.string().min(1).max(500), path: z.string().min(1).max(500),
      summary: z.string().min(1).max(300), patch: z.string().min(1).max(256 * 1024),
    }).strict(),
    result: z.object({ editId: z.string() }),
  },
  'budget.record': {
    params: z.object({
      requestId: z.string().min(1).max(200), ticketId: z.string().min(1).optional(), role: z.enum(ROLES), model: z.string().min(1).max(100),
      input: z.number().int().nonnegative(), cached: z.number().int().nonnegative(), output: z.number().int().nonnegative(),
      source: z.enum(['broker', 'desk', 'host']),
      /** The broker's input guess for this request, so admission can calibrate the next one. */
      estimatedInput: z.number().int().positive().optional(),
      /** The provider's rate-limit reading on this response (`x-codex-primary-*`), when it sent one. */
      limits: z.object({ primaryPct: z.number().min(0).max(100), windowMinutes: z.number().int().positive(), resetAt: z.number().int().nonnegative() }).strict().optional(),
    }).strict(),
    result: z.object({ weeklyPct: z.number().nullable() }),
  },
  /** How the provider answered the broker's last model request: a refused sign-in fails the `grant` self-watch. */
  'broker.upstream': {
    params: z.object({ status: z.number().int().min(100).max(599) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'budget.admit': {
    params: z.object({
      ticketId: z.string().min(1).optional(), role: z.enum(ROLES), model: z.string().min(1).max(100),
      estimate: z.object({ input: z.number().int().nonnegative(), cached: z.number().int().nonnegative(), output: z.number().int().nonnegative() }).strict(),
    }).strict(),
    result: z.union([
      z.object({ ok: z.literal(true), remainingPct: z.number().nullable() }),
      z.object({ ok: z.literal(false), reason: z.enum(['budget-pct', 'daily-pct', 'memory-pct', 'learning-pct', 'no-scale', 'ended']), message: z.string() }),
    ]),
  },
  'budget.status': {
    params: Empty,
    result: z.object({
      today: z.object({ pct: z.number(), byRole: z.record(z.string(), z.object({ pct: z.number(), input: z.number(), cached: z.number(), output: z.number() })) }),
      scale: z.object({ scale: z.number().nullable(), stale: z.boolean(), throughDay: z.string().nullable() }),
      dailyCapPct: z.number().nullable(),
    }),
  },
  'hands.endpoints': { params: Empty, result: z.object({ batonUrl: z.string(), proxyUrl: z.string() }) },
  'hands.mint': {
    params: z.object({ ticketId: z.string().min(1), leg: z.number().int().positive() }).strict(),
    result: z.object({ bearer: z.string() }),
  },
  'hands.revoke': {
    params: z.object({ ticketId: z.string().min(1), leg: z.number().int().positive().optional() }).strict(),
    result: z.object({ revoked: z.number().int() }),
  },
  'relay.runnable': {
    params: z.object({ max: z.number().int().positive().max(16) }).strict(),
    /** `local`: the Ticket runs on this machine's hands; otherwise on a linked site's. */
    result: z.object({ tickets: z.array(z.object({ ticketId: z.string(), explicit: z.boolean(), local: z.boolean() })), paused: z.boolean() }),
  },
  'relay.openLegs': { params: Empty, result: z.object({ legs: z.array(z.object({ legId: z.string(), ticketId: z.string() })) }) },
  'legs.start': {
    params: z.object({ ticketId: z.string().min(1), sessionId: z.string().min(1).max(200) }).strict(),
    result: z.object({ legId: z.string(), number: z.number().int() }),
  },
  'legs.end': {
    params: z.object({
      legId: z.string().min(1), ended: z.enum(['idle', 'crashed', 'budget', 'timeout', 'stopped', 'interrupted', 'stalled']),
      rounds: z.number().int().nonnegative(), error: z.string().max(2000).optional(),
      /** Where an attached folder's result went after this leg: a branch or a patch file. */
      delivered: z.string().min(1).max(600).optional(),
      /** A digest of the work folder when the leg ended (HEAD and uncommitted changes); unset when unreadable. */
      workMark: z.string().regex(/^[0-9a-f]{8,64}$/).optional(),
    }).strict(),
    result: z.object({ status: LegReportStatusSchema, stage: z.enum(STAGES) }),
  },
  'checks.pending': {
    params: Empty,
    result: z.object({ checks: z.array(z.object({ checkId: z.string(), ticketId: z.string(), kind: z.enum(['signoff', 'verdict']), local: z.boolean() })) }),
  },
  /** Marks the check started, mints the checker's bearer, and returns its narrow input. */
  'checks.start': { params: z.object({ checkId: z.string().min(1) }).strict(), result: z.object({ input: CheckInputSchema, bearer: z.string() }) },
  'checks.verdict': { params: z.object({ checkId: z.string().min(1) }).strict(), result: z.object({ verdict: CheckerVerdictSchema.nullable() }) },
  'checks.complete': {
    params: z.object({
      checkId: z.string().min(1),
      head: z.string().max(64).nullable(),
      /** Code runs of the contract's command criteria, made before the checker saw anything. */
      code: z.array(CodeRunSchema).max(20),
      /** Code re-runs of the checker's reproductions for its passes. */
      reproductions: z.array(CodeRunSchema).max(20),
      /** Set when the checker session failed: no verdict is judged. */
      error: z.string().max(2000).optional(),
    }).strict(),
    result: z.object({ result: z.enum(['pass', 'fail', 'error']), stage: z.enum(STAGES) }),
  },
  'campaign.view': { params: z.object({ ticketId: z.string().min(1) }).strict(), result: CampaignViewSchema },
  /** Field notes: fixed-template `tools` probes the relay runs through the hands daemon. */
  'probes.claim': {
    params: z.object({ max: z.number().int().positive().max(8) }).strict(),
    result: z.object({
      probes: z.array(z.union([
        z.object({ jobId: z.string(), site: z.string(), kind: z.literal('tools'), names: z.array(z.string()) }),
        /** A folder's layout on a remote machine. */
        z.object({ jobId: z.string(), site: z.string(), kind: z.literal('layout'), path: z.string() }),
        /** The egress tripwire on this install's machine. */
        z.object({ jobId: z.string(), site: z.string(), kind: z.literal('egress'), proxyPort: z.number().int() }),
      ])),
    }),
  },
  'probes.complete': {
    params: z.union([
      z.object({ jobId: z.string().min(1), probe: ToolsProbeSchema }).strict(),
      z.object({ jobId: z.string().min(1), layout: SiteLayoutSchema.nullable() }).strict(),
      z.object({ jobId: z.string().min(1), egress: EgressTripwireSchema }).strict(),
      z.object({ jobId: z.string().min(1), error: z.string().max(2000) }).strict(),
    ]),
    result: z.object({ ok: z.literal(true) }),
  },
  /** The host's model broker, for a site's `broker` streams: the relay tells the kernel where it listens. */
  'link.broker': {
    params: z.object({ url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{2,5}(\/.*)?$/) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  /** The machine a Ticket's legs run on: its name, its platform (the shell of its command lines) and whether its hands are this install's. */
  'sites.execFor': {
    params: z.object({ ticketId: z.string().min(1) }).strict(),
    result: WhereSchema,
  },
  /** The same for a machine by name: where a watch or probe job for it runs. */
  'sites.machine': {
    params: z.object({ name: z.string().min(1).max(40) }).strict(),
    result: WhereSchema,
  },
  /** The brief for one worker or checker session, rendered and recorded by the kernel. */
  'brief.for': {
    params: z.object({ ticketId: z.string().min(1), session: z.string().regex(/^(leg|check)-[1-9][0-9]{0,3}$/), role: z.enum(['worker', 'checker']) }).strict(),
    result: z.object({ briefId: z.string().nullable(), text: z.string(), site: z.string().nullable() }),
  },
  /** `rule_propose` from the owner's Desk: a lesson card for the owner's Keep. */
  'rules.propose': {
    params: z.object({
      triggerId: z.string().min(1), text: z.string().min(1).max(2000), surface: z.enum(['work', 'chat']),
      sites: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(10).optional(),
    }).strict(),
    result: z.object({ cardId: z.string(), offered: z.boolean() }),
  },
  /** The weekly scorecard as text, for the owner's `daemon_status` section `scorecard`. */
  'score.render': { params: Empty, result: z.object({ text: z.string() }) },
  /** `routine_propose` / `watch_propose` on the owner's Desk: compiled, stored, one card. */
  'files.propose': {
    params: z.object({ triggerId: z.string().min(1), kind: z.enum(['routine', 'watch']), text: z.string().min(10).max(16_000) }).strict(),
    result: z.object({ proposalId: z.string() }),
  },
  /** The owner's own routine or watch file from daemon's app (approved there): compiled, scanned and written at once. */
  'files.ownerApply': {
    params: z.object({ kind: z.enum(['routine', 'watch']), text: z.string().min(10).max(16_000), actor: z.string().min(1).max(100) }).strict(),
    result: z.object({ fileId: z.string(), text: z.string() }),
  },
  /** `site_adopt` on the owner's Desk. */
  'sites.adopt': {
    params: z.object({ triggerId: z.string().min(1), folder: z.string().min(3).max(500), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional() }).strict(),
    result: z.object({ site: z.string() }),
  },
  /** Watch probes in the hands world: claimed and answered by the relay. */
  'watches.claim': {
    params: z.object({ max: z.number().int().positive().max(8) }).strict(),
    result: z.object({
      jobs: z.array(z.union([
        /** `proxyToken`: this run's proxy bearer when it needs the network (a `deps` audit's registry). */
        z.object({ jobId: z.string(), watchId: z.string(), site: z.string(), cwd: z.string(), command: z.string(), timeoutSeconds: z.number().int(), proxyToken: z.string().optional() }),
        /** `disk` or `file-age` on a remote machine's path. */
        z.object({ jobId: z.string(), watchId: z.string(), site: z.string(), measure: z.object({ kind: z.enum(['disk', 'file-age']), path: z.string() }) }),
      ])),
    }),
  },
  'watches.complete': {
    params: z.union([
      z.object({ jobId: z.string().min(1), exitCode: z.number().int().nullable(), output: z.string().max(16 * 1024), timedOut: z.boolean(), ms: z.number().int().nonnegative() }).strict(),
      z.object({ jobId: z.string().min(1), measured: z.record(z.string(), z.number()).nullable() }).strict(),
      z.object({ jobId: z.string().min(1), error: z.string().max(2000) }).strict(),
    ]),
    result: z.object({ ok: z.literal(true) }),
  },
  /** The house rules an owner Desk session was shown (the chat surface's exposures). */
  'rules.deskShown': {
    params: z.object({ sessionId: z.string().min(1).max(200), ruleIds: z.array(z.string()).max(50) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  /** What a leg ran into, read from its session log by the host. */
  'sites.observe': {
    params: z.object({ legId: z.string().min(1), dshSessionId: z.string().min(1).max(200).nullable(), observation: LegObservationSchema }).strict(),
    result: z.object({ commands: z.number().int(), limits: z.number().int(), probes: z.number().int() }),
  },
  /** Worker `baton_run` requests: the relay claims each once, runs it through the hands daemon and answers. */
  'runs.claim': {
    params: z.object({ max: z.number().int().positive().max(16) }).strict(),
    result: z.object({ runs: z.array(z.object({ runId: z.string(), ticketId: z.string(), criterion: z.string(), command: z.string(), timeoutSeconds: z.number().int().positive() })) }),
  },
  'runs.complete': {
    params: z.union([
      z.object({ runId: z.string().min(1), exitCode: z.number().int().nullable(), output: z.string().max(16 * 1024), timedOut: z.boolean() }).strict(),
      z.object({ runId: z.string().min(1), error: z.string().max(2000) }).strict(),
    ]),
    result: z.object({ answered: z.boolean() }),
  },
  'tickets.get': {
    params: z.object({ ticketId: z.string().min(1) }).strict(),
    result: z.object({ ticket: TicketViewSchema, inbox: z.array(InboxNoteSchema) }),
  },
  'tickets.create': { params: TicketCreateSchema, result: z.object({ ticketId: z.string(), entryId: z.string() }) },
  /**
   * Work the owner asked for in daemon's app: the same Ticket as from chat, from the app's session
   * (which showed the call to the owner first, or runs in Full access). `requestId` makes a retry harmless.
   */
  'tickets.createFromApp': {
    params: TicketCreateSchema.omit({ triggerId: true, criteria: true, budgetPct: true }).extend({
      requestId: z.string().regex(/^[0-9a-f-]{8,64}$/),
      criteria: z.array(z.string().min(3).max(200)).min(1).max(5),
    }).strict(),
    result: z.object({ ticketId: z.string(), machine: z.string(), delivery: z.string() }),
  },
  /** The relay, once the work folder exists on this machine: the files sent with the request go into it (once). */
  'tickets.placeSent': { params: z.object({ ticketId: z.string().min(1) }).strict(), result: z.object({ placed: z.number().int().nonnegative() }) },
  'tickets.status': {
    params: z.object({ triggerId: z.string().min(1), ticketId: z.string().min(1).optional() }).strict(),
    result: z.object({ tickets: z.array(TicketViewSchema) }),
  },
  'tickets.message': {
    params: z.object({ triggerId: z.string().min(1), ticketId: z.string().min(1), text: z.string().min(1).max(4000) }).strict(),
    result: z.object({ noteId: z.string() }),
  },
  'tickets.stop': {
    params: z.object({ triggerId: z.string().min(1), ticketId: z.string().min(1), reason: z.string().min(1).max(300) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  /** The panel's chat: the owner posts; the history is the Thread's messages both ways. */
  'web.post': {
    params: z.object({ id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/), text: z.string().max(8000).optional(), button: z.string().max(64).optional(),
      /** The owner's 👍 or 👎 on one of daemon's messages: `<item id>:up|down`. */
      reaction: z.string().regex(/^[0-9a-f-]{8,64}:(up|down)$/).optional() }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'web.history': {
    params: z.object({ limit: z.number().int().min(1).max(200) }).strict(),
    result: z.object({
      messages: z.array(z.object({ id: z.string(), from: z.enum(['owner', 'daemon']), text: z.string(), at: z.string(), state: z.string(), buttons: z.array(z.object({ id: z.string(), label: z.string() })) })),
    }),
  },
  /** The learner: store an episode Capture labelled, then stage what the reflection proposed about it. */
  'learner.episode': { params: EpisodeSchema, result: z.object({ episodeId: z.string(), created: z.boolean() }) },
  'learner.stage': {
    params: z.object({ episodeId: z.string().min(1), candidates: z.array(z.unknown()).max(5) }).strict(),
    result: z.object({ results: z.array(z.object({ candidateId: z.string().nullable(), status: z.enum(['staged', 'rejected']), reason: z.string().optional() })) }),
  },
  /** Capture's work list: delivered Tickets and `/wrong` corrections, with the kernel's labelled records. */
  'learner.captureClaim': {
    params: z.object({ max: z.number().int().min(1).max(10) }).strict(),
    result: z.object({
      items: z.array(z.object({
        itemId: z.string(), kind: z.enum(['ticket', 'desk']), ref: z.string(), trigger: z.enum(['checker-recovery', 'multi-step', 'correction', 'fallback']),
        note: z.string().nullable(), spans: z.array(z.object({ origin: z.enum(ORIGIN_CLASSES), label: z.string(), text: z.string() })),
        legs: z.array(z.object({ number: z.number().int(), sessionId: z.string() })), ticketClass: z.string().nullable(),
      })),
    }),
  },
  'learner.captureDone': {
    params: z.object({ itemId: z.string().min(1), result: z.enum(['captured', 'skipped', 'failed']), detail: z.string().max(2000) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  /** Replays: sources the host may freeze, the frozen replay, and each A/B arm run. */
  'learner.replaySources': {
    params: z.object({ max: z.number().int().min(1).max(20) }).strict(),
    result: z.object({
      sources: z.array(z.object({
        ticketId: z.string(), title: z.string(), request: z.string(), taskClass: z.string(),
        checks: z.array(z.object({ id: z.string(), command: z.string(), expectExit: z.number().int(), expectOutput: z.string().optional(), timeoutSeconds: z.number().int() })),
      })),
    }),
  },
  'learner.replayAdd': {
    params: z.object({ ticketId: z.string().min(1), baseCommit: z.string().regex(/^[0-9a-f]{7,64}$/), repoPath: z.string().min(1).max(500), project: z.string().min(1).max(100), holdout: z.boolean() }).strict(),
    result: z.object({ replayId: z.string() }),
  },
  'learner.runStart': {
    params: z.object({ replayId: z.string().min(1), candidateId: z.string().min(1).nullable(), arm: z.enum(['with', 'without']), seed: z.number().int().min(0) }).strict(),
    result: z.object({ runId: z.string() }),
  },
  'learner.runEnd': {
    params: z.object({ runId: z.string().min(1), passed: z.boolean().nullable(), report: z.unknown(), error: z.string().max(2000).nullable() }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  /** Consolidate: the night's work list, judging a candidate from its runs, and the end of the night. */
  'learner.consolidateClaim': {
    params: Empty,
    result: z.object({ work: ConsolidateWorkSchema.nullable() }),
  },
  'learner.judge': {
    params: z.object({ runId: z.string().min(1), candidateId: z.string().min(1) }).strict(),
    result: z.object({ verdict: z.enum(['admit', 'narrow', 'reject', 'wait']), reason: z.string() }),
  },
  'learner.consolidateDone': {
    params: z.object({ runId: z.string().min(1), replays: z.number().int().min(0), stoppedBy: z.string().max(300).nullable() }).strict(),
    result: z.object({ line: z.string() }),
  },
  /** Skills a session loaded, so outcomes can be credited to them. */
  'learner.skillLoads': {
    params: z.object({ sessionId: z.string().min(1).max(200), ticketId: z.string().min(1).optional(), skills: z.array(z.string().min(1).max(64)).max(50) }).strict(),
    result: z.object({ recorded: z.number().int() }),
  },
  /**
   * Evolve: a search round's work, a proposed child (G6 first), each scored run, the
   * kernel's judgement, a rollout observation, a harness-change proposal for a person, the round's end.
   */
  'evolve.claim': {
    params: Empty,
    result: z.object({ work: EvolveWorkSchema.nullable() }),
  },
  'evolve.propose': {
    params: z.object({ roundId: z.string().min(1), parentId: z.string().min(1), body: z.string().max(20_000), rationale: z.string().max(1000) }).strict(),
    result: z.object({ variantId: z.string().nullable(), refused: z.string().nullable() }),
  },
  'evolve.run': {
    params: z.object({ roundId: z.string().min(1), variantId: z.string().min(1), replayId: z.string().min(1), seed: z.number().int().min(0), passed: z.boolean().nullable(), report: z.unknown(), error: z.string().max(2000).nullable() }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'evolve.judge': {
    params: z.object({ roundId: z.string().min(1), variantId: z.string().min(1) }).strict(),
    result: z.object({ verdict: z.enum(['baseline', 'kept', 'promoted', 'stopped', 'wait']), reason: z.string() }),
  },
  'evolve.observe': {
    params: z.object({ rolloutId: z.string().min(1), passed: z.number().int().min(0), total: z.number().int().min(1) }).strict(),
    result: z.object({ event: z.enum(['hold', 'advance', 'rollback', 'done']), reason: z.string() }),
  },
  'evolve.harness': {
    params: z.object({ roundId: z.string().min(1), title: z.string().min(1).max(120), problem: z.string().min(1).max(2000), proposal: z.string().min(1).max(4000) }).strict(),
    result: z.object({ proposalId: z.string().nullable(), branch: z.string().nullable(), refused: z.string().nullable() }),
  },
  'evolve.done': {
    params: z.object({ roundId: z.string().min(1), stoppedBy: z.string().max(300).nullable() }).strict(),
    result: z.object({ line: z.string() }),
  },
  /** The `/sites` text: adopted folders, machines and the folders each offers as `<machine>:<folder>`. */
  'sites.view': {
    params: z.object({}).strict(),
    result: z.object({ text: z.string() }),
  },
  /**
   * "Add a computer" on the Computer page: a pairing code and the join command per platform. With
   * no name the computer joins under its own name.
   */
  'sites.pair': {
    params: z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).nullable() }).strict(),
    result: z.union([
      z.object({ code: z.string(), minutes: z.number(), name: z.string().nullable(), windows: z.string(), linux: z.string(), install: z.string() }),
      z.object({ refused: z.string() }),
    ]),
  },
  /** What daemon can do right now for this Person (memory, learning, Evolve), read live so the Desk never guesses. */
  'self.status': {
    params: z.object({ personId: z.string().min(1) }).strict(),
    result: z.object({ lines: z.array(z.string()) }),
  },
  /** The Router: candidate cards under a lease, batch decisions, read-only lookups, stopping a rule's Ticket. */
  'router.claim': {
    params: z.object({ max: z.number().int().min(1).max(20) }).strict(),
    result: z.object({ cards: z.array(CandidateCardSchema) }),
  },
  'router.decide': {
    params: z.object({ decisions: z.array(DecisionItemSchema).min(1).max(20) }).strict(),
    result: z.object({ results: z.array(DecisionResultSchema) }),
  },
  'router.lookup': {
    params: z.object({ threadId: z.string().min(1) }).strict(),
    result: z.object({ tickets: z.array(TicketViewSchema) }),
  },
  'router.stop': {
    params: z.object({ ticketId: z.string().min(1), reason: z.string().min(1).max(300) }).strict(),
    result: z.object({ ok: z.literal(true) }),
  },
  'questions.ask': { params: QuestionAskSchema, result: z.object({ questionId: z.string() }) },
  'questions.status': { params: z.object({ questionId: z.string().regex(/^[0-9a-f]{16}$/) }).strict(), result: QuestionStatusSchema },
  'questions.cancel': { params: z.object({ questionId: z.string().regex(/^[0-9a-f]{16}$/) }).strict(), result: z.object({ ok: z.literal(true) }) },
  'health': { params: Empty, result: KernelHealthSchema },
  'panel.state': { params: Empty, result: PanelStateSchema },
  'panel.trace': { params: z.object({ query: z.string().min(1).max(200) }).strict(), result: PanelTraceSchema },
  /** The panel's kill-switch button: the same as `/pause all` and `/resume` from the owner. */
  /** The daemon app's Inbox, Automations and Activity in one read. */
  'console.board': { params: Empty, result: ConsoleBoardSchema },
  /** The owner's on/off switch for a routine or a watch from the app (the same as `/routine on|off`, `/watch on|off`). */
  'console.switch': {
    params: z.object({ kind: z.enum(['routine', 'watch']), id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), on: z.boolean() }).strict(),
    result: z.object({ text: z.string() }),
  },
  'panel.pause': { params: z.object({ paused: z.boolean() }).strict(), result: z.object({ paused: z.boolean() }) },
  'ledger.append': {
    params: LedgerAppendSchema,
    result: z.object({ id: z.string(), seq: z.number().int(), at: z.string() }),
  },
  'policy.current': { params: Empty, result: PolicyRevisionSchema },
  'policy.propose': {
    params: z.object({ policy: PolicySchema, author: z.string().min(1), reason: z.string().min(1) }).strict(),
    result: z.object({ revision: z.number().int().positive() }),
  },
  /** The current Policy, or the value at a dotted path, for the owner's Desk to read. */
  'policy.view': {
    params: z.object({ path: z.string().max(200).optional() }).strict(),
    result: z.object({ revision: z.number().int(), path: z.string(), value: z.unknown() }),
  },
  /** A settings change from the owner's Desk: sent with Apply / Discard; nothing changes until the owner presses Apply. */
  'policy.changePropose': {
    params: z.object({ triggerId: z.string().min(1), patch: z.record(z.string(), z.unknown()), summary: z.string().min(1).max(300) }).strict(),
    result: z.object({ changeId: z.string() }),
  },
  /** The owner's own settings change from the daemon app: the same checks as `policy.changePropose`, applied at once. */
  'policy.changeApply': {
    params: z.object({ patch: z.record(z.string(), z.unknown()), summary: z.string().min(1).max(300), actor: z.string().min(1).max(100) }).strict(),
    result: z.object({ revision: z.number().int().positive(), text: z.string() }),
  },
  /** The chat platforms in `gateway.yaml`: on or off, adapter state, which secrets are set (never their values). */
  'gateway.platforms': { params: Empty, result: PlatformsViewSchema },
  /** The owner's own change from the panel: secrets into the credential store, settings into `gateway.yaml`, the adapter restarted. */
  'gateway.platformApply': {
    params: z.object({ change: PlatformChangeSchema, actor: z.string().min(1).max(100) }).strict(),
    result: z.object({ text: z.string() }),
  },
  /** A platform change from the owner's Desk: sent with Apply / Discard; nothing changes until the owner presses Apply. */
  'gateway.platformPropose': {
    params: z.object({ triggerId: z.string().min(1), change: PlatformChangeSchema, summary: z.string().min(1).max(300) }).strict(),
    result: z.object({ changeId: z.string() }),
  },
  'quota.recordScales': {
    params: z.object({ scales: z.array(QuotaScaleSchema).max(5000) }).strict(),
    result: z.object({ stored: z.number().int() }),
  },
  /** "This account is me", pressed by the owner in daemon's app: the account joins the owner (and `owner.yaml`). */
  'identity.claimOwner': {
    params: z.object({ accountId: z.string().regex(/^[a-z][a-z0-9-]*:.{1,200}$/), actor: z.string().min(1).max(100) }).strict(),
    result: z.object({ text: z.string() }),
  },
  /** Where a Ticket's work folder is, for the app's download; `local` when it is on this machine. */
  'tickets.files': {
    params: z.object({ ticketId: z.string().min(1).max(64) }).strict(),
    result: z.object({ title: z.string(), site: z.string(), local: z.boolean(), path: z.string().nullable() }),
  },
  /** The app's Learning page: what daemon learned, about the owner, from corrections, at night and about each machine. */
  'console.learning': { params: Empty, result: ConsoleLearningSchema },
  /** The app's Runs page: work running now with its live progress, and the latest things daemon did. */
  'console.runs': { params: Empty, result: ConsoleRunsSchema },
  'console.machines': { params: Empty, result: ConsoleMachinesSchema },
} as const

export type MethodName = keyof typeof methods
export type MethodParams<M extends MethodName> = z.input<typeof methods[M]['params']>
export type MethodResult<M extends MethodName> = z.output<typeof methods[M]['result']>

export function isMethodName(name: unknown): name is MethodName {
  return typeof name === 'string' && Object.hasOwn(methods, name)
}

/** Wire frames. Requests carry a client-chosen id; the response echoes it. */
export interface RequestFrame { readonly id: number, readonly method: string, readonly params: unknown }
export type ResponseFrame =
  | { readonly id: number, readonly ok: true, readonly result: unknown }
  | { readonly id: number, readonly ok: false, readonly error: { readonly code: string, readonly message: string } }

/** Handshake frames, in order (see auth.ts). */
export type HandshakeFrame =
  | { readonly type: 'hello', readonly nonce: string }
  | { readonly type: 'challenge', readonly nonce: string, readonly proof: string }
  | { readonly type: 'auth', readonly proof: string }
  | { readonly type: 'ready' }

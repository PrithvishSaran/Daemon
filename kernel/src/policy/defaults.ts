import { BackupPolicySchema, BriefPolicySchema, EvolvePolicySchema, GatewayPolicySchema, LearnerPolicySchema, MemoryPolicySchema, type Policy, RouterPolicySchema, ReportPolicySchema, SelfWorkPolicySchema, LinkPolicySchema, HandsPolicySchema, SitesPolicySchema, StandingPolicySchema, TicketsPolicySchema, WatchesPolicySchema } from '@daemon/contract'

/**
 * Policy revision 1, written at first boot. Owner choices (2026-11-07): Terra by default, Sol as
 * the `demanding` route, no caps by default. Every value is a setting the owner can revise.
 */
export const DEFAULT_POLICY: Policy = {
  // Published credits per million tokens (developers.openai.com/codex/pricing, fetched 2026-11-07).
  models: {
    'gpt-6-astra': { uncached: 250, cached: 25, output: 1250 },
    'gpt-6.1-sol': { uncached: 50, cached: 2.5, output: 250 },
    'gpt-6.1-terra': { uncached: 25, cached: 1.25, output: 125 },
    'gpt-6-sol': { uncached: 50, cached: 5, output: 250 },
    'gpt-5.6-sol': { uncached: 100, cached: 10, output: 500 },
  },
  routes: {
    default: { provider: 'openai-codex', model: 'gpt-6.1-terra', effort: 'medium' },
    demanding: { provider: 'openai-codex', model: 'gpt-6.1-sol', effort: 'high' },
    roles: {},
  },
  caps: {
    dailyGlobalPct: null,
    perTicketPct: null,
    learningDailyPct: null,
    memoryDailyPct: null,
  },
  quota: {
    weeklyPerPrimary: 0.156,
    conservativeWindowDays: 14,
    ownScaleDriftPct: 30,
    ownScaleMinDays: 8,
    health: {
      maxWapePct: 25,
      maxAbsSignedErrorPct: 20,
      maxUnderPredictedShare: 1 / 3,
    },
  },
  gateway: GatewayPolicySchema.parse({}),
  tickets: TicketsPolicySchema.parse({}),
  memory: MemoryPolicySchema.parse({}),
  router: RouterPolicySchema.parse({}),
  learner: LearnerPolicySchema.parse({}),
  evolve: EvolvePolicySchema.parse({}),
  sites: SitesPolicySchema.parse({}),
  brief: BriefPolicySchema.parse({}),
  standing: StandingPolicySchema.parse({}),
  report: ReportPolicySchema.parse({}),
  watches: WatchesPolicySchema.parse({}),
  backup: BackupPolicySchema.parse({}),
  selfWork: SelfWorkPolicySchema.parse({}),
  link: LinkPolicySchema.parse({}),
  hands: HandsPolicySchema.parse({}),
}

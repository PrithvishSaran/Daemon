import { createHash } from 'node:crypto'
import { z } from 'zod'

/**
 * The learner: episodes made of origin-labelled spans, candidate lessons a reflection
 * proposes about them, and what Consolidate records. Origins are assigned by code from where the
 * text came from, never by a model.
 */

export const ORIGIN_CLASSES = ['owner', 'trusted', 'known', 'bot', 'web', 'file', 'tool', 'memory', 'agent'] as const
export type OriginClass = typeof ORIGIN_CLASSES[number]

/** Origins below rung 4: an instruction-like lesson may never come from them (G1). */
export const LOW_ORIGINS: ReadonlySet<OriginClass> = new Set(['known', 'bot', 'web', 'file', 'memory'])

export const SpanSchema = z.object({
  id: z.string().regex(/^s\d{1,4}$/),
  origin: z.enum(ORIGIN_CLASSES),
  /** Where it came from, for people reading the record (`leg 3 web_fetch`, `checker finding`). */
  label: z.string().max(120),
  text: z.string().max(8000),
}).strict()

export type Span = z.output<typeof SpanSchema>

export const EpisodeSchema = z.object({
  kind: z.enum(['ticket', 'desk']),
  /** A Ticket id, or a Desk session id. */
  ref: z.string().min(1).max(200),
  /** What made it worth capturing. */
  trigger: z.enum(['checker-recovery', 'multi-step', 'correction', 'fallback']),
  /** `failure`: unresolved, so nothing from it is ever captured. */
  outcome: z.enum(['success', 'failure', 'corrected']),
  spans: z.array(SpanSchema).min(1).max(400),
}).strict()

export type Episode = z.output<typeof EpisodeSchema>

export const SkillNameSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64)
export const TASK_CLASSES = ['quick', 'task', 'campaign'] as const

export const SkillScopeSchema = z.object({
  /** Project folder names (the worktree's or repository's last path segment), `*` as a wildcard. */
  projects: z.array(z.string().min(1).max(100)).max(10).optional(),
  taskClasses: z.array(z.enum(TASK_CLASSES)).max(3).optional(),
  /** Site names: the scope a house rule or skill applies to, matched on `DAEMON_SITE`. */
  sites: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)).max(10).optional(),
}).strict()

export type SkillScope = z.output<typeof SkillScopeSchema>

/** Use identical scope rules for the catalog and for scoring replays. Only an explicit site matches sites. */
export function matchesSkillScope(scope: SkillScope, project: string | null, taskClass: string | null, site: string | null = null): boolean {
  const glob = (p: string, v: string) => new RegExp('^' + p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i').test(v)
  const projectOk = !scope.projects?.length || (project !== null && scope.projects.some(p => glob(p, project)))
  const classOk = !scope.taskClasses?.length || (taskClass !== null && (scope.taskClasses as readonly string[]).includes(taskClass))
  return projectOk && classOk && (!scope.sites?.length || (site !== null && scope.sites.includes(site)))
}

/** One lesson as the reflection proposes it: one delta against one skill, never a rewrite. */
export const CandidateDraftSchema = z.object({
  /** `rule`: one short house rule for the owner's Keep, not a library skill. */
  kind: z.enum(['skill-add', 'skill-refine', 'skill-scope', 'rule']),
  /** The skill: a new name for `skill-add`, an existing one otherwise. */
  skill: SkillNameSchema,
  description: z.string().min(1).max(300),
  /** The rule text: the new skill's body, a section appended to an existing one, or empty for a scope change. */
  delta: z.string().max(4000),
  scope: SkillScopeSchema.default({}),
  /** For a `rule`: `work` (worker legs) or `chat` (the owner's Desk). */
  surface: z.enum(['work', 'chat']).optional(),
  /** What would show it works, as a replay criterion. */
  check: z.string().min(1).max(500),
  /** The spans of the episode the lesson rests on. */
  evidence: z.array(z.string().regex(/^s\d{1,4}$/)).min(1).max(20),
}).strict()

export type CandidateDraft = z.output<typeof CandidateDraftSchema>

export const CandidateBatchSchema = z.object({
  candidates: z.array(CandidateDraftSchema).max(3),
}).strict()

export type CandidateBatch = z.output<typeof CandidateBatchSchema>

/** The reflection's output schema in dsh's JSON Schema subset (`outputSchema`). */
export const CANDIDATE_BATCH_JSON_SCHEMA = {
  type: 'object',
  properties: {
    candidates: {
      type: 'array',
      description: 'At most three lessons; none is a fine answer.',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['skill-add', 'skill-refine', 'skill-scope', 'rule'] },
          skill: { type: 'string', description: 'kebab-case skill name' },
          description: { type: 'string', description: 'One line: when this skill applies.' },
          delta: { type: 'string', description: 'The rule text in Markdown; empty for skill-scope.' },
          scope: {
            type: 'object',
            properties: {
              projects: { type: 'array', items: { type: 'string' } },
              taskClasses: { type: 'array', items: { type: 'string', enum: ['quick', 'task', 'campaign'] } },
              sites: { type: 'array', items: { type: 'string' } },
            },
            additionalProperties: false,
          },
          surface: { type: 'string', enum: ['work', 'chat'], description: 'For kind rule: work (background work) or chat (how you talk to the owner).' },
          check: { type: 'string', description: 'What a replay would show if the lesson works.' },
          evidence: { type: 'array', items: { type: 'string', description: 'span id, e.g. s3' } },
        },
        required: ['kind', 'skill', 'description', 'delta', 'scope', 'check', 'evidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['candidates'],
  additionalProperties: false,
} as const

/** Whether a Ticket's replay is held out: a stable split by hash, so it never moves. */
export function isHoldout(ticketId: string, share: number): boolean {
  return Number.parseInt(createHash('sha256').update(`holdout:${ticketId}`).digest('hex').slice(0, 8), 16) / 0x1_0000_0000 < share
}

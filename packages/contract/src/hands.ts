import { z } from 'zod'
import { type LegObservation, TOOL_NAME, type ToolsProbe } from './sites.ts'

/**
 * The hands daemon's pipe protocol: after the key handshake, a connection sends
 * control frames, or one `attach` frame after which it carries a child's raw stdio (ACP, ndjson).
 */

/** Env names a spawn may set on the child; everything else comes from the daemon's own allowlist. */
export const SPAWN_ENV_NAMES = ['DAEMON_BROKER_URL', 'DAEMON_HANDS_TOKEN', 'DAEMON_BATON_URL', 'DAEMON_BATON_ROLE', 'DAEMON_TICKET_ID', 'DAEMON_SKILL_LIBRARY', 'DAEMON_TICKET_CLASS', 'DAEMON_SITE', 'HTTP_PROXY', 'HTTPS_PROXY'] as const

/** Which baton tools a child gets: a quick/task worker, a campaign worker, or a checker. */
export const BATON_ROLES = ['worker', 'campaign', 'checker'] as const

const TICKET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** `<date>-<title>-<id>`: the work folder's readable name. */
const WORKSPACE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/
const SESSION_ID = /^[A-Za-z0-9_-]{1,80}$/

/** Path probes the hands daemon measures with a fixed template. */
export const MEASURE_KINDS = ['layout', 'endpoints', 'disk', 'file-age'] as const
export type MeasureKind = typeof MEASURE_KINDS[number]

/** What `work-commit` did: whether anything changed, and the patch it wrote for a folder that is no repository. */
export interface WorkCommit {
  /** The attached folder is a git repository: the result is fetched from the work folder's HEAD. */
  readonly repository: boolean
  readonly changed: boolean
  readonly patchFile: string | null
}

export const HandsRequestSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('spawn'),
    ticketId: z.string().regex(TICKET_ID),
    /** Which worker session for the Ticket: `leg-<n>`, `check-<n>`. */
    session: z.string().regex(/^(leg|check)-[1-9][0-9]{0,3}$/),
    /** Must be inside the Ticket's own folder. */
    cwd: z.string().min(1).max(500),
    env: z.partialRecord(z.enum(SPAWN_ENV_NAMES), z.string().max(4096)),
  }).strict(),
  z.object({
    op: z.literal('exec'),
    ticketId: z.string().regex(TICKET_ID),
    /** Must be inside the Ticket's own folder. */
    cwd: z.string().min(1).max(500),
    /** A `HANDS_SHELL` command: a contract check or a checker's reproduction. */
    command: z.string().min(1).max(1000),
    timeoutSeconds: z.number().int().positive().max(1800),
  }).strict(),
  /** A fixed-template probe for field notes: names are resolved on PATH, never a command line. */
  z.object({ op: z.literal('probe'), kind: z.literal('tools'), names: z.array(z.string().regex(TOOL_NAME)).max(60) }).strict(),
  /** A watch probe in a site's folder: the owner's watch-file command or a fixed git/audit line. */
  z.object({
    op: z.literal('watch'), watchId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), cwd: z.string().min(3).max(500),
    command: z.string().min(1).max(1000), timeoutSeconds: z.number().int().positive().max(900),
    /** The kernel's egress proxy with this run's bearer, for a run that needs the network. */
    proxy: z.string().url().max(600).optional(),
  }).strict(),
  /**
   * A fixed read-only template over a path on this machine: the site probe, the starter
   * endpoints, and the `disk` and `file-age` watch probes. Nothing is run.
   */
  z.object({ op: z.literal('measure'), kind: z.enum(MEASURE_KINDS), path: z.string().min(1).max(500) }).strict(),
  /** The egress tripwire: a fixed template; the kernel's proxy port is the one thing it may reach. */
  z.object({ op: z.literal('egress'), proxyPort: z.number().int().min(1).max(65535) }).strict(),
  /** Makes a Ticket's work folder ready for a leg and returns it; the brain never builds a site path. */
  z.object({
    op: z.literal('work-prepare'), ticketId: z.string().regex(TICKET_ID), campaign: z.boolean(),
    workspace: z.object({ attached: z.string().min(3).max(500).nullable(), mode: z.enum(['direct', 'copy']).nullable(), name: z.string().regex(WORKSPACE_NAME) }).strict(),
    maxMb: z.number().int().positive().max(100_000),
  }).strict(),
  /** The work folder of a Ticket, prepared or not. */
  z.object({ op: z.literal('work-locate'), ticketId: z.string().regex(TICKET_ID) }).strict(),
  /** After a copy-mode leg: commit what the worker left; a folder that is no repository gets a patch beside its session link. */
  z.object({ op: z.literal('work-commit'), ticketId: z.string().regex(TICKET_ID), leg: z.number().int().positive(), name: z.string().regex(WORKSPACE_NAME), attached: z.string().min(3).max(500) }).strict(),
  /** What a leg ran into, read from its session log here. */
  z.object({ op: z.literal('work-observe'), ticketId: z.string().regex(TICKET_ID), dshSessionId: z.string().regex(SESSION_ID) }).strict(),
  /** The leg's session log in chunks, for Capture on the brain. */
  z.object({ op: z.literal('work-log'), ticketId: z.string().regex(TICKET_ID), dshSessionId: z.string().regex(SESSION_ID), offset: z.number().int().nonnegative(), max: z.number().int().positive().max(512 * 1024) }).strict(),
  z.object({ op: z.literal('attach'), spawnId: z.string().regex(/^[0-9a-f]{16}$/) }).strict(),
  z.object({ op: z.literal('kill'), spawnId: z.string().regex(/^[0-9a-f]{16}$/) }).strict(),
  z.object({ op: z.literal('list') }).strict(),
])

export type HandsRequest = z.infer<typeof HandsRequestSchema>

export const HandsChildSchema = z.object({
  spawnId: z.string(),
  ticketId: z.string(),
  session: z.string(),
  pid: z.number().int().nullable(),
  startedAt: z.string(),
  attached: z.boolean(),
})

export type HandsChild = z.infer<typeof HandsChildSchema>

export const EgressTripwireSchema = z.object({
  direct: z.enum(['blocked', 'open']),
  dns: z.enum(['blocked', 'open']),
  proxy: z.enum(['up', 'down']),
}).strict()
export type EgressTripwire = z.infer<typeof EgressTripwireSchema>

export type HandsReply =
  | { readonly ok: true, readonly spawnId: string, readonly pid: number | null }
  | { readonly ok: true, readonly attached: true }
  | { readonly ok: true, readonly killed: boolean }
  | { readonly ok: true, readonly children: readonly HandsChild[] }
  | { readonly ok: true, readonly exitCode: number | null, readonly output: string, readonly timedOut: boolean, readonly ms: number }
  | { readonly ok: true, readonly probe: ToolsProbe }
  | { readonly ok: true, readonly measured: Record<string, unknown> | null }
  | { readonly ok: true, readonly egress: EgressTripwire }
  | { readonly ok: true, readonly work: string }
  | { readonly ok: true, readonly commit: WorkCommit | null }
  | { readonly ok: true, readonly observation: LegObservation }
  | { readonly ok: true, readonly chunk: string, readonly size: number }
  | { readonly ok: false, readonly error: { readonly code: string, readonly message: string } }

/**
 * The shell hands-world commands run in on a machine (contract checks, reproductions, watch probes):
 * Windows PowerShell 5.1 on Windows, POSIX `sh` elsewhere. A command line is composed for the shell
 * of the machine that runs it, never for the composing process's.
 */
export function handsShell(platform: string): 'Windows PowerShell' | 'POSIX sh' {
  return platform === 'win32' ? 'Windows PowerShell' : 'POSIX sh'
}

/** The commit a Ticket's work folder started from, recorded when the hands daemon makes the folder (a clone's history is not the work). */
export const WORK_BASE_REF = 'refs/daemon/base'

/** That commit as an expression in the machine's hands shell; a folder made before the ref existed falls back to its first commit. */
export function workBaseExpr(platform: string): string {
  return platform === 'win32'
    ? `$(git rev-parse -q --verify ${WORK_BASE_REF}; if ($LASTEXITCODE) { git rev-list --max-parents=0 HEAD })`
    : `$(git rev-parse -q --verify ${WORK_BASE_REF} || git rev-list --max-parents=0 HEAD)`
}

/** The shell of this machine's hands world. Model-facing text in a worker names it: the worker runs where its checks run. */
export const HANDS_SHELL = handsShell(process.platform)

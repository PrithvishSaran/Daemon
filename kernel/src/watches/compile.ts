import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import { z } from 'zod'
import { TimingSchema, checkTiming } from '../routines/timing.ts'

/**
 * A watch file: `<OS_HOME>/watches/<id>.md`, YAML front matter, then notes for the
 * owner that no model ever sees. A watch is a standing order by the owner's hand: their own edit, or
 * their Apply press on bytes the kernel stored.
 */

const SITE = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/)

export const ProbeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('command'), run: z.string().min(1).max(500), timeoutSeconds: z.number().int().positive().max(900).default(300), extract: z.string().max(200).optional() }).strict(),
  z.object({ kind: z.literal('git'), check: z.enum(['uncommitted-age', 'unpushed-age']) }).strict(),
  z.object({ kind: z.literal('deps') }).strict(),
  z.object({ kind: z.literal('http'), url: z.url({ protocol: /^https?$/ }), method: z.enum(['GET', 'HEAD']).default('GET'), timeoutSeconds: z.number().int().positive().max(60).default(15) }).strict(),
  z.object({ kind: z.literal('tls'), host: z.string().regex(/^[A-Za-z0-9.-]{1,253}$/), port: z.number().int().min(1).max(65535).default(443) }).strict(),
  z.object({ kind: z.literal('disk'), path: z.string().min(1).max(400).optional() }).strict(),
  z.object({ kind: z.literal('file-age'), path: z.string().min(1).max(400) }).strict(),
  z.object({ kind: z.literal('github-checks'), repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), branch: z.string().min(1).max(200) }).strict(),
])

export const ExpectSchema = z.object({
  exit: z.number().int().optional(),
  outputMatches: z.string().max(200).optional(),
  number: z.object({ max: z.number().optional(), min: z.number().optional() }).strict().optional(),
  changed: z.literal(false).optional(),
  maxDays: z.number().positive().optional(),
  high: z.number().int().min(0).optional(),
  critical: z.number().int().min(0).optional(),
  status: z.number().int().min(100).max(599).optional(),
  maxMs: z.number().int().positive().optional(),
  json: z.object({ path: z.string().regex(/^[\w.[\]]+$/), equals: z.union([z.string(), z.number(), z.boolean()]) }).strict().optional(),
  minDays: z.number().positive().optional(),
  minGb: z.number().positive().optional(),
  maxHours: z.number().positive().optional(),
  state: z.literal('success').optional(),
}).strict()

export const WatchSpecSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  title: z.string().min(3).max(80).optional(),
  /** Needed by the probes that run in a folder (command, git, deps). */
  site: SITE.optional(),
  timing: TimingSchema,
  probe: ProbeSchema,
  expect: ExpectSchema.default({}),
  failAfter: z.number().int().min(1).max(20).optional(),
  recoverAfter: z.number().int().min(1).max(20).default(1),
  deliver: z.object({ severity: z.enum(['digest', 'next', 'interrupt']).default('digest') }).strict().prefault({}),
  then: z.object({ routine: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), maxPerWeek: z.number().int().min(1).max(14).default(2) }).strict().optional(),
  enabled: z.boolean().default(true),
}).strict()

export type WatchSpec = z.output<typeof WatchSpecSchema>
export type Probe = z.output<typeof ProbeSchema>

export interface CompiledWatch {
  readonly spec: WatchSpec & { readonly failAfter: number }
  readonly notes: string
  readonly hash: string
}

/** Probes that run in a site's folder through the hands daemon. */
export const HANDS_PROBES: ReadonlySet<Probe['kind']> = new Set(['command', 'git', 'deps'])

export function compileWatch(fileName: string, text: string, minEveryMinutes: number): CompiledWatch {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) throw new Error('a watch file starts with YAML front matter between --- lines')
  const parsed = WatchSpecSchema.safeParse(parse(match[1]!))
  if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join('.') || 'front matter'}: ${i.message}`).join('; '))
  const spec = parsed.data
  if (`${spec.id}.md` !== fileName) throw new Error(`the id "${spec.id}" must match the file name ${fileName}`)
  if (spec.timing.kind === 'on-watch') throw new Error('a watch runs on the clock: on-watch is for routines')
  checkTiming(spec.timing)
  const shortest = HANDS_PROBES.has(spec.probe.kind) ? Math.max(15, minEveryMinutes) : minEveryMinutes
  if (spec.timing.kind === 'every' && spec.timing.minutes < shortest) throw new Error(`timing.minutes: the shortest interval for this probe is ${shortest} minutes`)
  if (HANDS_PROBES.has(spec.probe.kind) && spec.site === undefined) throw new Error(`site: a ${spec.probe.kind} probe runs in a site's folder; name the site`)
  if (spec.probe.kind === 'command' && spec.probe.extract !== undefined) new RegExp(spec.probe.extract)
  if (spec.expect.outputMatches !== undefined) new RegExp(spec.expect.outputMatches)
  const notes = match[2]!.trim()
  if (notes.length > 8000) throw new Error('the notes are over 8000 characters')
  // Slow daily probes fire on the first failure; frequent ones wait for a second.
  const failAfter = spec.failAfter ?? (spec.timing.kind === 'every' ? 2 : 1)
  return { spec: { ...spec, failAfter }, notes, hash: createHash('sha256').update(text).digest('hex') }
}

/** The card's summary, written by code from the compiled file, never by a model. */
export function summarize(spec: WatchSpec & { failAfter: number }): string {
  const what = describeProbe(spec.probe, spec.site)
  const when = describeTiming(spec.timing)
  const tell = spec.deliver.severity === 'interrupt' ? 'Interrupts you at once' : spec.deliver.severity === 'next' ? 'Tells you in your next message' : 'Tells you in the digest'
  const then = spec.then ? ` Then runs routine ${spec.then.routine}, at most ${spec.then.maxPerWeek === 1 ? 'once' : spec.then.maxPerWeek === 2 ? 'twice' : `${spec.then.maxPerWeek} times`} a week.` : ''
  return `${what} ${when}. ${tell} when it starts failing${spec.failAfter > 1 ? ` (${spec.failAfter} failures in a row)` : ''} and when it recovers.${then}`
}

function describeProbe(probe: Probe, site: string | undefined): string {
  const where = site ? ` in ${site}` : ''
  switch (probe.kind) {
    case 'command': return `Runs \`${probe.run}\`${where}`
    case 'git': return `Checks for ${probe.check === 'uncommitted-age' ? 'old uncommitted changes' : 'old unpushed commits'}${where}`
    case 'deps': return `Audits the dependencies${where}`
    case 'http': return `Requests ${probe.url}`
    case 'tls': return `Checks the certificate of ${probe.host}`
    case 'disk': return `Checks free disk space${probe.path ? ` on ${probe.path}` : ''}`
    case 'file-age': return `Checks how old ${probe.path} is`
    case 'github-checks': return `Checks the CI of ${probe.repo} ${probe.branch}`
  }
}

export function describeTiming(timing: WatchSpec['timing']): string {
  switch (timing.kind) {
    case 'daily': return `every day at ${timing.at}`
    case 'weekly': return `every ${timing.days.join(', ')} at ${timing.at}`
    case 'every': return `every ${timing.minutes} minutes`
    case 'cron': return `on cron ${timing.cron.expression}`
    case 'at': return `once at ${timing.at}`
    default: return 'never on the clock'
  }
}

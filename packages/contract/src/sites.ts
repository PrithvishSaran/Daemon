import { z } from 'zod'

/**
 * Sites and field notes: the places work happens and the typed facts code
 * measured about them. Every field is validated against a strict pattern, so nothing stored here
 * can carry an instruction; the one free-text field, a `verified` command line, is a signed
 * contract's criterion.
 */

export const TOOL_NAME = /^[a-z0-9][a-z0-9._+-]{0,31}$/
export const VERSION = /^[0-9][0-9A-Za-z.+-]{0,31}$/
export const SITE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

/**
 * A machine's own name as a site name: "Eli's-Laptop.local" → "eli-s-laptop". Null when nothing
 * usable is left, so the caller picks a fallback instead.
 */
export function toSiteName(text: string): string | null {
  const name = text.split('.')[0]!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '')
  return SITE_NAME.test(name) ? name : null
}
/** A `package.json` script name that may become a `declared` command. */
export const SCRIPT_NAME = /^[a-z0-9:_-]{1,40}$/

export const COMMAND_PURPOSES = ['install', 'build', 'test', 'lint', 'typecheck', 'format', 'run', 'check'] as const
export const FACT_SOURCES = ['probe', 'declared', 'observed', 'verified'] as const

/** Error classes matched by code in tool errors; the line a model sees is written in code. */
export const LIMIT_CLASSES = ['child-process-refused', 'egress-refused', 'write-outside-workspace'] as const
export type LimitClass = typeof LIMIT_CLASSES[number]

const ProbedToolSchema = z.object({
  name: z.string().regex(TOOL_NAME),
  present: z.boolean(),
  version: z.string().regex(VERSION).nullable(),
  path: z.string().max(400).nullable(),
}).strict()

/** What the hands daemon's `tools` probe measured in the hands world. */
export const ToolsProbeSchema = z.object({
  os: z.object({ platform: z.string().max(20), release: z.string().max(40), arch: z.string().max(20) }).strict(),
  shells: z.array(z.object({ name: z.string().regex(TOOL_NAME), version: z.string().regex(VERSION).nullable(), role: z.enum(['checks']) }).strict()).max(4),
  tools: z.array(ProbedToolSchema).max(80),
}).strict()
export type ToolsProbe = z.infer<typeof ToolsProbeSchema>

const PURPOSE = z.enum(COMMAND_PURPOSES)

/** The site probe, measured by the hands daemon on the machine that has the folder. */
export const SiteLayoutSchema = z.object({
  layout: z.object({
    vcs: z.literal('git').nullable(),
    packageManager: z.enum(['pnpm', 'npm', 'yarn', 'bun', 'cargo', 'go']).nullable(),
    workspace: z.boolean(),
    languages: z.array(z.enum(['TypeScript', 'JavaScript', 'Rust', 'Go', 'Python'])).max(5),
  }).strict(),
  declared: z.array(z.object({ purpose: PURPOSE, line: z.string().regex(/^(pnpm|npm|yarn|bun) (install|run [a-z0-9:_-]{1,40})$|^(cargo|go) (build|test)( \.\/\.\.\.)?$/) }).strict()).max(60),
  manifestHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()
export type SiteLayoutMeasured = z.infer<typeof SiteLayoutSchema>

/** What a folder points at outside itself, read from its files on its machine. */
export const EndpointsSchema = z.object({
  github: z.object({ repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/), branch: z.string().regex(/^[A-Za-z0-9._\/-]{1,200}$/) }).strict().nullable(),
  url: z.string().url().max(300).nullable(),
}).strict()

/** A leg's outcomes read from its session log by the host. */
export const LegObservationSchema = z.object({
  /** Shell lines that finished without error, with their time; the kernel keeps only declared ones. */
  commands: z.array(z.object({ line: z.string().min(1).max(200), ms: z.number().int().nonnegative() }).strict()).max(200),
  limits: z.array(z.enum(LIMIT_CLASSES)).max(10),
  missing: z.array(z.string().regex(TOOL_NAME)).max(20),
}).strict()
export type LegObservation = z.infer<typeof LegObservationSchema>

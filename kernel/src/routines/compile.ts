import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import { z } from 'zod'
import { TimingSchema, checkTiming } from './timing.ts'

/**
 * A routine file: `<OS_HOME>/routines/<id>.md`, YAML front matter between `---` lines,
 * then the instructions. The owner writes these files; nothing else can create a standing order.
 */

export const RoutineSpecSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  title: z.string().min(3).max(80).optional(),
  timing: TimingSchema,
  deliverTo: z.object({ person: z.literal('owner'), severity: z.enum(['next', 'digest']).default('next') }).strict().prefault({ person: 'owner' }),
  scope: z.string().min(10).max(2000),
  class: z.enum(['quick', 'task']).default('quick'),
  /**
   * The folder the work reads: an absolute path inside Policy `tickets.attachRoots`, or
   * `<machine>:<folder>` a site offered. A routine always works on a copy: a standing order never
   * writes the owner's folder.
   */
  folder: z.string().min(3).max(500).optional(),
  criteria: z.array(z.string().min(3).max(200)).min(1).max(5).default(['The brief is delivered, naming any source that could not be read']),
  /** Hosts the run may reach through the egress proxy; Policy's default list when omitted. */
  allowed: z.array(z.string().min(1)).optional(),
  /** Actions this standing order pre-authorises, e.g. `github-comment`. */
  approve: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,40}$/)).default([]),
  budget: z.object({ weeklyPct: z.number().positive().max(100).optional(), minutes: z.number().int().positive().max(24 * 60).optional() }).strict().default({}),
  enabled: z.boolean().default(true),
}).strict()

export type RoutineSpec = z.output<typeof RoutineSpecSchema>

export interface CompiledRoutine {
  readonly spec: RoutineSpec
  readonly instructions: string
  readonly hash: string
}

export function compileRoutine(fileName: string, text: string): CompiledRoutine {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) throw new Error('a routine file starts with YAML front matter between --- lines')
  const parsed = RoutineSpecSchema.safeParse(parse(match[1]!))
  // One readable line per problem: this text goes to the owner in chat and on the panel.
  if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join('.') || 'front matter'}: ${i.message}`).join('; '))
  const spec = parsed.data
  if (`${spec.id}.md` !== fileName) throw new Error(`the id "${spec.id}" must match the file name ${fileName}`)
  checkTiming(spec.timing)
  const instructions = match[2]!.trim()
  if (instructions.length > 8000) throw new Error('the instructions are over 8000 characters')
  return { spec, instructions, hash: createHash('sha256').update(text).digest('hex') }
}

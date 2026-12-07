import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DaemonPaths } from '@daemon/contract'
import { parse } from 'yaml'
import { z } from 'zod'

/** How to start one child process. */
const ProcessSpecSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
}).strict()

/**
 * `<OS_HOME>/supervisor/supervisor.yaml`, written by the install script. Holds commands and timings
 * only; no secrets.
 */
export const SupervisorConfigSchema = z.object({
  kernel: ProcessSpecSchema,
  /** `null` runs the kernel alone (no dsh host). */
  host: ProcessSpecSchema.nullable(),
  /**
   * The hands daemon while it runs under the owner's account. After the worker-principal
   * install it is its own startup task as `dsh-hands`, and this stays `null`.
   */
  hands: ProcessSpecSchema.nullable().default(null),
  /**
   * The panel's loopback page. It runs inside the stack because tools in the owner's desktop
   * session cannot reach a boot-started kernel (G1, owner decision (a)). `null` runs no panel.
   */
  panel: ProcessSpecSchema.nullable().default(null),
  /**
   * The site link: started only when `install.yaml` says `role: site`, which runs the
   * hands daemon and this and nothing else. `null` on an install that never joined a brain.
   */
  siteLink: ProcessSpecSchema.nullable().default(null),
  healthIntervalMs: z.number().int().positive().default(30_000),
  /** Consecutive failed kernel health checks before a restart. */
  maxFailedChecks: z.number().int().positive().default(3),
  backoff: z.object({
    initialMs: z.number().int().positive().default(5_000),
    maxMs: z.number().int().positive().default(300_000),
    /** Give up after this many restarts of one process within `windowMs`. */
    maxRestarts: z.number().int().positive().default(5),
    windowMs: z.number().int().positive().default(1_800_000),
  }).strict().default({ initialMs: 5_000, maxMs: 300_000, maxRestarts: 5, windowMs: 1_800_000 }),
  logs: z.object({
    maxBytes: z.number().int().positive().default(20 * 1024 * 1024),
    files: z.number().int().positive().default(10),
  }).strict().default({ maxBytes: 20 * 1024 * 1024, files: 10 }),
}).strict()

export type SupervisorConfig = z.output<typeof SupervisorConfigSchema>
export type ProcessSpec = z.output<typeof ProcessSpecSchema>

export function configPath(paths: DaemonPaths): string {
  return join(paths.supervisorDir, 'supervisor.yaml')
}

export function loadConfig(paths: DaemonPaths): SupervisorConfig {
  const file = configPath(paths)
  if (!existsSync(file)) throw new Error(`${file} not found; run the install script first`)
  return SupervisorConfigSchema.parse(parse(readFileSync(file, 'utf8')))
}

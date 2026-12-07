import { OfficeSkillProvider } from './skill.ts'
import { type OfficeTool, officeTools } from './tools.ts'

/**
 * The Office add-on's plugin row (its own dsh bundle: on or off on the app's Plugins page).
 * - In a worker (DAEMON_WORKTREE set; the hands profile is workers only) every tool is registered,
 *   with `office_guide`, and paths are confined to the Ticket's worktree.
 * - In the app's host the tools are registered once, for the agents whose preset is listed in
 *   `presets` (default daemon and daemon-ops): a plain registration would reach every agent, the Desk
 *   and the Router included. The skills go to the host's skill catalog (shown where a skill tool is).
 */

export const name = 'daemon-office'
export const inject = ['tools']

export interface OfficeConfig {
  /** Presets whose agents get the office tools. */
  readonly presets?: readonly string[]
}

export const DEFAULT_PRESETS = ['daemon', 'daemon-ops'] as const

type When = (step: { agent?: { ctx: unknown } }) => boolean

interface OfficeHost {
  readonly tools: { register(tool: OfficeTool, options?: { when: When }): () => void }
  get(name: 'skills'): { registerProvider(create: () => OfficeSkillProvider): () => void } | undefined
  get(name: 'agentPresets'): { composedPreset(ctx: unknown): string | undefined } | undefined
}

/** True for a step of an agent built from one of `presets`. */
export function presetGate(host: Pick<OfficeHost, 'get'>, presets: readonly string[]): When {
  return ({ agent }) => {
    if (agent === undefined) return false
    const preset = host.get('agentPresets')?.composedPreset(agent.ctx)
    return preset !== undefined && presets.includes(preset)
  }
}

export function apply(ctx: unknown, config: OfficeConfig = {}): void {
  const host = ctx as OfficeHost
  const worktree = process.env.DAEMON_WORKTREE
  if (worktree) {
    for (const tool of officeTools({ base: worktree, confined: true, guide: true })) host.tools.register(tool)
    return
  }
  const when = presetGate(host, config.presets ?? DEFAULT_PRESETS)
  for (const tool of officeTools({ base: process.cwd(), confined: false })) host.tools.register(tool, { when })
  host.get('skills')?.registerProvider(() => new OfficeSkillProvider())
}

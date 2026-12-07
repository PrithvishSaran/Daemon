import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type DaemonPaths, resolveRoute } from '@daemon/contract'
import { type KernelClient, readCurrentPolicy, withReadOnly } from '@daemon/core'
import { presetSetup } from '@daemon/desk'
import type { Agent, DshSeams } from '@daemon/desk/dsh-seams'
import { routerRules } from './prompt.ts'
import { renderCards } from './render.ts'
import { routerTools } from './tools.ts'

export const ROUTER_PRESET = 'daemon-router'
export const ROUTER_SESSION = 'router-1'

export type RouterSeams = Pick<DshSeams, 'agents' | 'agentPresets' | 'workspaceRegistry' | 'permissionPresets' | 'sessionController'>

/**
 * The evaluation lane in the host: one long-lived dsh session that receives candidate
 * cards, never raw messages. While it is working, nothing new is claimed; candidates it leaves
 * undecided are offered again by the kernel when their lease runs out.
 */
export class Router {
  private readonly dsh: RouterSeams
  private readonly kernel: Pick<KernelClient, 'call'>
  private readonly paths: DaemonPaths
  private readonly equipped = new WeakSet<Agent>()

  constructor(dsh: RouterSeams, kernel: Pick<KernelClient, 'call'>, paths: DaemonPaths) {
    this.dsh = dsh
    this.kernel = kernel
    this.paths = paths
  }

  /** One round: claim a batch of cards if the session is free, and hand them to it. Returns how many. */
  async tick(): Promise<number> {
    if (this.dsh.agents.get(ROUTER_SESSION)?.status === 'running') return 0
    const { policy } = withReadOnly(this.paths.dbPath, readCurrentPolicy)
    const { cards } = await this.kernel.call('router.claim', { max: policy.router.batchMax })
    if (cards.length === 0) return 0
    const agent = await this.agent()
    agent.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: renderCards(cards) }],
      source: { kind: 'router', triggerIds: cards.map(c => c.triggerId), form: 'candidates' },
    })
    return cards.length
  }

  private async agent(): Promise<Agent> {
    const live = this.dsh.agents.get(ROUTER_SESSION)
    if (live) return this.equip(live)
    const resolved = await this.dsh.sessionController.resolveAgent(ROUTER_SESSION)
    if ('agent' in resolved) return this.equip(resolved.agent)
    return this.equip(await this.create())
  }

  private async create(): Promise<Agent> {
    const preset = await this.dsh.agentPresets.resolve(ROUTER_PRESET)
    const scope = await this.dsh.agentPresets.acquireScope(preset.id)
    try {
      const dir = join(this.paths.osHome, 'router')
      mkdirSync(dir, { recursive: true })
      const workspace = await this.dsh.workspaceRegistry.create(dir)
      const { policy } = withReadOnly(this.paths.dbPath, readCurrentPolicy)
      const { provider, model, effort } = resolveRoute(policy, 'router')
      const { agent } = await this.dsh.agents.create({
        sessionId: ROUTER_SESSION,
        meta: { cwd: workspace.path, agentPreset: preset.id },
        agentOptions: { provider, model, ...effort ? { reasoningEffort: effort } : {} },
        setup: presetSetup(this.dsh, preset.id),
      })
      await workspace.attachSession(ROUTER_SESSION)
      this.dsh.permissionPresets.set(agent.session, 'read-only')
      await this.dsh.sessionController.rename({ sessionId: ROUTER_SESSION, title: 'Router' })
      return agent
    } finally {
      await scope[Symbol.asyncDispose]()
    }
  }

  /** Tools and rules once per live agent; they unwind with it. */
  private equip(agent: Agent): Agent {
    if (this.equipped.has(agent)) return agent
    this.equipped.add(agent)
    for (const tool of routerTools(this.kernel)) agent.ctx.tools.register(tool)
    agent.ctx.systemPrompt.section({ name: 'daemon-router', order: 9000, interpolate: false, text: routerRules })
    return agent
  }
}

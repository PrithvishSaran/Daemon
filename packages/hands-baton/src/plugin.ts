import { type KeeperAgents, compactionObserver } from './keeper.ts'
import type { BatonTool } from './tools.ts'
import { batonTools } from './tools.ts'

/**
 * Loaded into the `daemon-hands` profile. The hands daemon gives each child the kernel's baton URL
 * and the leg's token; without both this plugin registers nothing (it is not a worker).
 */

export const name = 'daemon-hands-baton'
export const inject = ['tools', 'agents']

interface ToolsContext {
  readonly tools: { register(tool: BatonTool): () => void }
  readonly agents: KeeperAgents
  on(event: 'session/event', listener: ReturnType<typeof compactionObserver>): () => void
}

export async function apply(ctx: unknown): Promise<void> {
  const url = process.env.DAEMON_BATON_URL
  const bearer = process.env.DAEMON_HANDS_TOKEN
  if (!url || !bearer) return
  const role = process.env.DAEMON_BATON_ROLE === 'campaign' || process.env.DAEMON_BATON_ROLE === 'checker' ? process.env.DAEMON_BATON_ROLE : 'worker'
  const host = ctx as ToolsContext
  for (const tool of batonTools({ url, bearer }, role)) host.tools.register(tool)
  // Reads the machine the worker is really on. A runtime copied before this package existed simply goes without.
  await import('@daemon/resources/plugin').then(({ apply: applyResources }) => applyResources(ctx)).catch(() => {})  // The context keeper watches worker sessions; a checker never compacts long enough to matter.
  if (role !== 'checker') host.on('session/event', compactionObserver({ url, bearer }, host.agents))
}

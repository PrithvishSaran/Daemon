import { resolvePaths } from '@daemon/contract'
import { withReadOnly } from '@daemon/core'
import type { Context } from '@deepseek-ai/cordis'
import { searchTool } from './tools.ts'

/**
 * `memory_search` over the owner's memory (memory is owner only), read-only and with item ids.
 * Level 1's ask subagent (`daemon-memory-ask`) has it as its one tool, so its answer can
 * cite what it used; the owner's `daemon` and `daemon-ops` app presets mount it too.
 */

export const name = 'daemon-memory-search'
export const inject = ['tools']

export function apply(ctx: Context): void {
  const { dbPath } = resolvePaths()
  const owner = () => {
    const row = withReadOnly(dbPath, db => db.prepare("SELECT person_id FROM persons WHERE class = 'owner'").get())
    if (!row) throw new Error('there is no owner yet')
    return String(row.person_id)
  }
  const tools = (ctx as unknown as { tools: { register(tool: unknown): () => void } }).tools
  tools.register(searchTool({ dbPath, personId: owner, label: 'owner', showIds: true }))
}

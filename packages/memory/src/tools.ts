import type { KernelClient } from '@daemon/core'
import { withReadOnly } from '@daemon/core'
import { recallBlock } from './blocks.ts'
import { recall } from './recall.ts'

/**
 * The owner's Desk memory tools. `memory_search` reads `os.db` read-only; drops by the
 * trust filter go to the ledger. `memory_remember` asks the kernel, which accepts only the owner's
 * own words from the message being answered.
 */

/** At most 1,200 tokens on the Desk. */
const DESK_RECALL_CHARS = 4800

export interface MemoryToolContext {
  readonly dbPath: string
  readonly personId: string
  readonly label: string
  readonly kernel: KernelClient
  /** The Trigger being answered, if any. */
  readonly triggerId: () => string | undefined
}

/** The tool shape the Desk registers (`RawTool` in `@daemon/desk`'s dsh seams). */
export interface MemoryTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: { readonly schema: Record<string, unknown>, readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }> }
  readonly execute: (args: Record<string, unknown>, exec?: { readonly signal: AbortSignal }) => Promise<unknown>
}

/** A text result. dsh checks every result against `schema`, so text travels as `{ result }`; the model sees the text. */
export const asText = {
  schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
  render: (_a: unknown, value: unknown) => [{ type: 'text' as const, text: (value as { result: string }).result }],
}
const asObject = { schema: { type: 'object', additionalProperties: true }, render: (_a: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] }

/**
 * `memory_search` over one Person's memory, read-only. The Desk and Level 1's ask subagent both
 * use it; `onDropped` hears what the trust filter removed.
 */
export function searchTool(c: { dbPath: string, personId: () => string, label: string, showIds?: boolean, onDropped?: (drop: { id: string, reason: string }) => void }): MemoryTool {
  return {
    name: 'memory_search',
    description: 'Search what you remember from past conversations with your owner (facts they stated, things they asked you to remember, what was said). Use it when they refer to something earlier that you do not see here.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Words to look for.' } }, required: ['query'], additionalProperties: false },
    output: asText,
    async execute(args) {
      const now = new Date()
      const result = withReadOnly(c.dbPath, db => recall(db, { personIds: [c.personId()], query: String(args.query), now, maxChars: DESK_RECALL_CHARS }))
      for (const drop of result.dropped) c.onDropped?.(drop)
      return { result: recallBlock(result.items, c.label, now, c.showIds, DESK_RECALL_CHARS) }
    },
  }
}

export function memoryTools(c: MemoryToolContext): MemoryTool[] {
  return [
    searchTool({
      dbPath: c.dbPath, personId: () => c.personId, label: c.label,
      onDropped: drop => void c.kernel.call('ledger.append', { kind: 'memory.filtered', actor: 'desk', subject: drop.id, data: { reason: drop.reason } }).catch(() => {}),
    }),
    {
      name: 'memory_remember',
      description: 'Pin a fact when your owner asks you to remember it. Pass their own words (e.g. "I prefer PowerShell"); anything they did not write in this message is refused.',
      parameters: { type: 'object', properties: { fact: { type: 'string', description: 'The fact, in the owner\'s own words from their message.' } }, required: ['fact'], additionalProperties: false },
      output: asObject,
      async execute(args) {
        const triggerId = c.triggerId()
        if (!triggerId) throw new Error('there is no message to remember from')
        await c.kernel.call('memory.remember', { triggerId, text: String(args.fact) })
        return { remembered: true }
      },
    },
  ]
}

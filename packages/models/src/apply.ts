import { isDeepStrictEqual } from 'node:util'
import { type Listing, type RouteModelLike, nextModels } from './codex.ts'

/** Saves the account's list on the `llm-pi-ai` row, through dsh's ConfigEditor, when it has changed. */

const ROUTE = 'openai-codex'
const LLM_ROW = 'llm-pi-ai'
const DEFAULT_MODEL_ROW = 'agent-default-model'

interface Entry {
  readonly options: { readonly id: string, readonly config?: Record<string, unknown> }
}

export interface ConfigEditorLike {
  entries(): Entry[]
  edit(entry: Entry, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

const routeOf = (config: Record<string, unknown> | undefined) => ((config?.providers ?? {}) as Record<string, Record<string, unknown>>)[ROUTE] ?? {}

/** Returns whether anything changed. An empty listing never replaces a working list. */
export async function applyListing(editor: ConfigEditorLike, listing: Extract<Listing, { kind: 'models' }>): Promise<boolean> {
  if (listing.models.length === 0) return false
  const entries = editor.entries()
  const llm = entries.find(entry => entry.options.id === LLM_ROW)
  if (llm === undefined) throw new Error(`no ${LLM_ROW} row to update`)
  const current = (routeOf(llm.options.config).models ?? []) as RouteModelLike[]
  const defaults = entries.find(entry => entry.options.id === DEFAULT_MODEL_ROW)?.options.config
  const keep = defaults?.provider === ROUTE && typeof defaults.model === 'string' ? [defaults.model] : []
  const models = nextModels(listing.models, current, keep)
  if (isDeepStrictEqual(models, current)) return false
  await editor.edit(llm, (config) => {
    const providers = (config.providers ?? {}) as Record<string, Record<string, unknown>>
    return { ...config, providers: { ...providers, [ROUTE]: { ...providers[ROUTE], models } } }
  })
  return true
}

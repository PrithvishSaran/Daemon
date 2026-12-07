/**
 * The account's model list from the Codex backend, and its translation into dsh's route entries.
 * The endpoint filters by client version; daemon sends a high one so a new model is never hidden
 * because this code is older than the release.
 */

export const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models'
const CLIENT_VERSION = '99.0.0'

/** The reasoning levels dsh can select. The endpoint's `ultra` has no dsh level, so it is not offered. */
const DSH_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const DSH_INPUTS = ['text', 'image'] as const

export interface CodexModel {
  readonly slug: string
  readonly displayName: string
  readonly contextWindow: number
  readonly efforts: readonly string[]
  readonly input: readonly string[]
  readonly priority: number
}

/** One entry of dsh's `providers.openai-codex.models`. */
export interface RouteModel {
  readonly id: string
  readonly name: string
  readonly contextWindow: number
  readonly input: readonly string[]
  readonly reasoningEfforts: false | Readonly<Record<string, string | null>>
}

export type Listing =
  | { readonly kind: 'models', readonly models: readonly CodexModel[], readonly etag: string | null }
  | { readonly kind: 'unchanged' }

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/** The listed models of one reply, best first. Rows the account hides or that are malformed are left out. */
export function parseListing(body: unknown): CodexModel[] {
  const rows = (body as { models?: unknown } | null)?.models
  if (!Array.isArray(rows)) throw new Error('the models endpoint answered without a "models" list')
  return rows.flatMap((row: Record<string, unknown>): CodexModel[] => {
    if (typeof row?.slug !== 'string' || row.slug === '' || row.visibility !== 'list') return []
    if (typeof row.context_window !== 'number' || !Number.isInteger(row.context_window) || row.context_window <= 0) return []
    const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels as Array<{ effort?: unknown }> : []
    return [{
      slug: row.slug,
      displayName: typeof row.display_name === 'string' && row.display_name !== '' ? row.display_name : row.slug,
      contextWindow: row.context_window,
      efforts: strings(levels.map(level => level?.effort)),
      input: strings(row.input_modalities),
      priority: typeof row.priority === 'number' ? row.priority : Number.MAX_SAFE_INTEGER,
    }]
  }).sort((a, b) => a.priority - b.priority)
}

/** dsh's entry for one model. `off` and `minimal` follow how the route has always declared them. */
export function toRouteModel(model: CodexModel): RouteModel {
  const levels = DSH_LEVELS.filter(level => model.efforts.includes(level))
  const input = DSH_INPUTS.filter(kind => model.input.includes(kind))
  return {
    id: model.slug,
    name: model.displayName,
    contextWindow: model.contextWindow,
    input: input.length > 0 ? input : ['text'],
    reasoningEfforts: levels.length === 0
      ? false
      : { off: null, minimal: levels[0]!, ...Object.fromEntries(levels.map(level => [level, level])) },
  }
}

/**
 * The route's next model list: the account's, plus any `keep` id the account no longer lists, carried
 * over from `current`, so a default model that disappears does not break the chats that use it.
 */
export function nextModels(listed: readonly CodexModel[], current: readonly RouteModelLike[], keep: readonly string[]): RouteModelLike[] {
  const next: RouteModelLike[] = listed.map(toRouteModel)
  for (const id of keep) {
    if (next.some(model => model.id === id)) continue
    next.push(current.find(model => model.id === id) ?? { id })
  }
  return next
}

/** A configured entry may name only an id (the rest then comes from dsh's catalog). */
export type RouteModelLike = Partial<RouteModel> & { readonly id: string }

/** Reads the account's list. `etag` from the last reply makes an unchanged list a cheap 304. */
export async function fetchListing(grant: { token: string, accountId: string }, etag: string | null, signal: AbortSignal, request: typeof fetch = fetch): Promise<Listing> {
  const response = await request(`${CODEX_MODELS_URL}?client_version=${CLIENT_VERSION}`, {
    headers: {
      'authorization': `Bearer ${grant.token}`,
      'chatgpt-account-id': grant.accountId,
      'originator': 'daemon',
      'accept': 'application/json',
      ...etag === null ? {} : { 'if-none-match': etag },
    },
    signal,
  })
  if (response.status === 304) return { kind: 'unchanged' }
  if (!response.ok) throw new Error(`the models endpoint answered HTTP ${response.status}`)
  return { kind: 'models', models: parseListing(await response.json()), etag: response.headers.get('etag') }
}

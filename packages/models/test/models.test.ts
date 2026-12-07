import { describe, expect, it } from 'vitest'
import { type CodexModel, fetchListing, nextModels, parseListing, toRouteModel } from '../src/codex.ts'
import { type ConfigEditorLike, applyListing } from '../src/apply.ts'

const row = (slug: string, over: Record<string, unknown> = {}) => ({
  slug,
  display_name: slug.toUpperCase(),
  visibility: 'list',
  context_window: 272000,
  priority: 1,
  input_modalities: ['text', 'image'],
  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }],
  ...over,
})

const model = (slug: string): CodexModel => parseListing({ models: [row(slug)] })[0]!

describe('reading the account\'s list', () => {
  it('keeps listed models, best first, and drops hidden and malformed rows', () => {
    const models = parseListing({
      models: [
        row('gpt-6.1-terra', { priority: 3 }),
        row('gpt-6.2-astra', { priority: 2 }),
        row('gpt-reserve', { visibility: 'hide' }),
        row('no-window', { context_window: 0 }),
        { display_name: 'no slug' },
        null,
      ],
    })
    expect(models.map(m => m.slug)).toEqual(['gpt-6.2-astra', 'gpt-6.1-terra'])
  })

  it('refuses a reply that is not a model list', () => {
    expect(() => parseListing({ detail: 'nope' })).toThrow('without a "models" list')
  })
})

describe('the route entry for a model', () => {
  it('offers every level dsh has, and leaves out ultra', () => {
    expect(toRouteModel(model('gpt-6.2-astra'))).toEqual({
      id: 'gpt-6.2-astra',
      name: 'GPT-6.2-ASTRA',
      contextWindow: 272000,
      input: ['text', 'image'],
      reasoningEfforts: { off: null, minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
  })

  it('keeps only the inputs dsh can send', () => {
    expect(toRouteModel(parseListing({ models: [row('gpt-6.2-sol', { input_modalities: ['text', 'image', 'audio'] })] })[0]!).input).toEqual(['text', 'image'])
  })

  it('declares a model with no reasoning levels as non-reasoning', () => {
    expect(toRouteModel(parseListing({ models: [row('plain', { supported_reasoning_levels: [] })] })[0]!).reasoningEfforts).toBe(false)
  })

  it('never sets maxTokens, which dsh would treat as a per-request cap', () => {
    expect(toRouteModel(model('gpt-6.2-astra'))).not.toHaveProperty('maxTokens')
  })
})

describe('the next list', () => {
  it('carries over a default the account stopped listing', () => {
    const next = nextModels([model('gpt-6.2-astra')], [{ id: 'gpt-6.1-terra', name: 'Terra', contextWindow: 500000 }, { id: 'gone' }], ['gpt-6.1-terra'])
    expect(next.map(m => m.id)).toEqual(['gpt-6.2-astra', 'gpt-6.1-terra'])
    expect(next[1]).toMatchObject({ name: 'Terra', contextWindow: 500000 })
  })

  it('does not list a kept model twice', () => {
    expect(nextModels([model('gpt-6.2-astra')], [], ['gpt-6.2-astra']).map(m => m.id)).toEqual(['gpt-6.2-astra'])
  })
})

describe('saving the list', () => {
  function editor(models: unknown[]) {
    const llm = { options: { id: 'llm-pi-ai', config: { providers: { 'openai-codex': { transport: 'sse', models }, 'other': { apiKeyEnv: 'KEY' } } } as Record<string, unknown> } }
    const defaults = { options: { id: 'agent-default-model', config: { provider: 'openai-codex', model: 'gpt-6.1-terra' } } }
    const edits: Array<Record<string, unknown>> = []
    const service: ConfigEditorLike = {
      entries: () => [llm, defaults],
      edit: async (_entry, change) => {
        edits.push(change(llm.options.config))
      },
    }
    return { service, edits }
  }

  it('updates only the Codex route\'s models', async () => {
    const { service, edits } = editor([{ id: 'gpt-6.1-terra' }])
    expect(await applyListing(service, { kind: 'models', models: [model('gpt-6.2-astra')], etag: null })).toBe(true)
    expect(edits[0]).toMatchObject({ providers: { 'other': { apiKeyEnv: 'KEY' }, 'openai-codex': { transport: 'sse' } } })
    const saved = (edits[0]!.providers as Record<string, { models: Array<{ id: string }> }>)['openai-codex']!.models
    expect(saved.map(m => m.id)).toEqual(['gpt-6.2-astra', 'gpt-6.1-terra'])
  })

  it('writes nothing when the list is the same', async () => {
    const { service, edits } = editor([toRouteModel(model('gpt-6.1-terra'))])
    expect(await applyListing(service, { kind: 'models', models: [model('gpt-6.1-terra')], etag: null })).toBe(false)
    expect(edits).toEqual([])
  })

  it('never replaces a working list with an empty one', async () => {
    const { service, edits } = editor([{ id: 'gpt-6.1-terra' }])
    expect(await applyListing(service, { kind: 'models', models: [], etag: null })).toBe(false)
    expect(edits).toEqual([])
  })
})

describe('asking the endpoint', () => {
  const grant = { token: 'token-value', accountId: 'account-1' }
  const signal = new AbortController().signal

  it('sends the account\'s token and a client version that hides nothing', async () => {
    const seen: Array<{ url: string, headers: Record<string, string> }> = []
    const request = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string> })
      return new Response(JSON.stringify({ models: [row('gpt-6.2-astra')] }), { headers: { etag: 'W/"1"' } })
    }) as unknown as typeof fetch
    const listing = await fetchListing(grant, null, signal, request)
    expect(listing).toMatchObject({ kind: 'models', etag: 'W/"1"' })
    expect(seen[0]!.url).toContain('client_version=99.0.0')
    expect(seen[0]!.headers).toMatchObject({ 'authorization': 'Bearer token-value', 'chatgpt-account-id': 'account-1' })
  })

  it('reads a 304 as unchanged', async () => {
    const request = (async () => new Response(null, { status: 304 })) as unknown as typeof fetch
    expect(await fetchListing(grant, 'W/"1"', signal, request)).toEqual({ kind: 'unchanged' })
  })

  it('reports a refusal without echoing the token', async () => {
    const request = (async () => new Response('denied', { status: 401 })) as unknown as typeof fetch
    await expect(fetchListing(grant, null, signal, request)).rejects.toThrow('HTTP 401')
    await expect(fetchListing(grant, null, signal, request)).rejects.not.toThrow('token-value')
  })
})

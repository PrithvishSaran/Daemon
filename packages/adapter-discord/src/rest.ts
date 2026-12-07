/** A minimal Discord REST client. The token is sent as a header and never put into errors. */

export class DiscordError extends Error {
  readonly status: number
  readonly retryAfter: number | undefined

  constructor(status: number, message: string, retryAfter?: number) {
    super(`discord ${status}: ${message}${retryAfter ? ` (retry after ${retryAfter} s)` : ''}`)
    this.status = status
    this.retryAfter = retryAfter
  }

  /** A bad token, or a gateway refusing the bot's intents: retrying cannot help. */
  get isFatal(): boolean {
    return this.status === 401 || this.status === 4004 || (this.status >= 4010 && this.status <= 4014)
  }
}

export interface DiscordRestOptions {
  readonly token: () => string
  readonly apiBase?: string
  readonly fetch?: typeof globalThis.fetch
}

export class DiscordRest {
  private readonly token: () => string
  private readonly apiBase: string
  private readonly fetch: typeof globalThis.fetch

  constructor(options: DiscordRestOptions) {
    this.token = options.token
    this.apiBase = options.apiBase ?? 'https://discord.com/api/v10'
    this.fetch = options.fetch ?? globalThis.fetch
  }

  /** The token for the gateway's Identify; a missing token is a fatal error naming no value. */
  botToken(): string {
    try {
      return this.token()
    } catch (error) {
      throw new DiscordError(401, error instanceof Error ? error.message : 'bot token is not set')
    }
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.send<T>(method, path, body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, signal)
  }

  /** A message with files: `payload_json` plus `files[n]` parts (Discord's upload form). */
  async requestWithFiles<T>(path: string, payload: Record<string, unknown>, files: ReadonlyArray<{ name: string, bytes: Uint8Array }>, signal?: AbortSignal): Promise<T> {
    const form = new FormData()
    form.append('payload_json', JSON.stringify({ ...payload, attachments: files.map((f, id) => ({ id, filename: f.name })) }))
    files.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.bytes]), f.name))
    return this.send<T>('POST', path, { body: form }, signal)
  }

  private async send<T>(method: 'GET' | 'POST', path: string, request: { headers?: Record<string, string>, body?: string | FormData }, signal?: AbortSignal): Promise<T> {
    let response: Response
    try {
      response = await this.fetch(`${this.apiBase}${path}`, {
        method,
        ...request,
        headers: { 'authorization': `Bot ${this.botToken()}`, ...request.headers },
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (error instanceof DiscordError || signal?.aborted) throw error
      throw new DiscordError(0, `network error during ${method} ${path.split('?')[0]}`)
    }
    if (response.status === 204) return undefined as T
    const json = await response.json().catch(() => ({})) as { message?: string, retry_after?: number }
    if (!response.ok) throw new DiscordError(response.status, json.message ?? 'request failed', json.retry_after)
    return json as T
  }
}

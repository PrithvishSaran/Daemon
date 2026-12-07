/** A minimal Slack Web API client. Tokens never appear in an error message or a log line. */

/** Slack's `error` codes that mean the token itself is bad: retrying cannot help. */
const AUTH_ERRORS = new Set(['not_authed', 'invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'no_permission', 'missing_scope', 'not_allowed_token_type'])

export class SlackError extends Error {
  readonly status: number
  readonly code: string
  /** Seconds Slack asks us to wait (HTTP 429 `Retry-After`). */
  readonly retryAfter: number | undefined

  constructor(status: number, code: string, retryAfter?: number) {
    super(`slack ${status}: ${code}${retryAfter ? ` (retry after ${retryAfter} s)` : ''}`)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }

  get isAuthFailure(): boolean {
    return this.status === 401 || AUTH_ERRORS.has(this.code)
  }
}

export interface SlackApiOptions {
  /** The bot token (`xoxb-…`): Web API calls. */
  readonly botToken: () => string
  /** The app-level token (`xapp-…`): `apps.connections.open` only. */
  readonly appToken: () => string
  readonly apiBase?: string
  readonly fetch?: typeof globalThis.fetch
}

export class SlackApi {
  private readonly options: SlackApiOptions
  private readonly apiBase: string
  private readonly fetch: typeof globalThis.fetch

  constructor(options: SlackApiOptions) {
    this.options = options
    this.apiBase = options.apiBase ?? 'https://slack.com/api'
    this.fetch = options.fetch ?? globalThis.fetch
  }

  async call<T extends object>(method: string, params: Record<string, unknown>, signal: AbortSignal | undefined, token: 'bot' | 'app' = 'bot'): Promise<T> {
    let secret: string
    try {
      secret = token === 'bot' ? this.options.botToken() : this.options.appToken()
    } catch (error) {
      throw new SlackError(401, error instanceof Error ? error.message : `${token} token is not set`)
    }
    let response: Response
    try {
      response = await this.fetch(`${this.apiBase}/${method}`, {
        method: 'POST',
        headers: { 'authorization': `Bearer ${secret}`, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(params),
        ...signal ? { signal } : {},
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new SlackError(0, `network error during ${method}`)
    }
    if (response.status === 429) throw new SlackError(429, 'ratelimited', Number(response.headers.get('retry-after') ?? 1))
    const body = await response.json().catch(() => ({})) as { ok?: boolean, error?: string }
    if (!body.ok) throw new SlackError(response.status, body.error ?? 'request_failed')
    return body as T
  }

  /** The upload step of `files.getUploadURLExternal` → POST bytes → `files.completeUploadExternal`. */
  async upload(url: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const response = await this.fetch(url, { method: 'POST', body: bytes, ...signal ? { signal } : {} })
    if (!response.ok) throw new SlackError(response.status, 'upload_failed')
  }
}

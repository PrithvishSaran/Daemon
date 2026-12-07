/** A minimal Telegram Bot API client. The token is never put into an error message or a log line. */

export class TelegramError extends Error {
  readonly status: number
  /** Seconds Telegram asks us to wait (HTTP 429). */
  readonly retryAfter: number | undefined

  constructor(status: number, description: string, retryAfter?: number) {
    super(`telegram ${status}: ${description}${retryAfter ? ` (retry after ${retryAfter} s)` : ''}`)
    this.status = status
    this.retryAfter = retryAfter
  }

  /** A bad or revoked token: retrying cannot help. */
  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 404
  }
}

export interface TelegramApiOptions {
  readonly token: () => string
  readonly apiBase?: string
  readonly fetch?: typeof globalThis.fetch
}

export class TelegramApi {
  private readonly token: () => string
  private readonly apiBase: string
  private readonly fetch: typeof globalThis.fetch

  constructor(options: TelegramApiOptions) {
    this.token = options.token
    this.apiBase = options.apiBase ?? 'https://api.telegram.org'
    this.fetch = options.fetch ?? globalThis.fetch
  }

  async call<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.post<T>(method, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) }, signal)
  }

  /** A call that uploads one file (e.g. `sendDocument`); object params are sent as JSON fields. */
  async callWithFile<T>(method: string, params: Record<string, unknown>, file: { field: string, name: string, bytes: Uint8Array }, signal?: AbortSignal): Promise<T> {
    const form = new FormData()
    for (const [key, value] of Object.entries(params)) form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
    form.append(file.field, new Blob([file.bytes]), file.name)
    return this.post<T>(method, { body: form }, signal)
  }

  private async post<T>(method: string, request: { headers?: Record<string, string>, body: string | FormData }, signal?: AbortSignal): Promise<T> {
    let token: string
    try {
      token = this.token()
    } catch (error) {
      throw new TelegramError(401, error instanceof Error ? error.message : 'bot token is not set')
    }
    let response: Response
    try {
      response = await this.fetch(`${this.apiBase}/bot${token}/${method}`, {
        method: 'POST',
        ...request,
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      // Network errors from fetch can echo the URL, which contains the token: report only the cause.
      throw new TelegramError(0, `network error during ${method}`)
    }
    const body = await response.json().catch(() => ({})) as { ok?: boolean, result?: T, description?: string, parameters?: { retry_after?: number } }
    if (!body.ok) throw new TelegramError(response.status, body.description ?? 'request failed', body.parameters?.retry_after)
    return body.result as T
  }
}

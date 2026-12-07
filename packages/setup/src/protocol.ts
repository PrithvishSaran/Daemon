/**
 * The private channel between `daemon setup` (the CLI, pipe server) and its plugin inside a
 * short-lived dsh process (pipe client). Newline-delimited JSON, the same framing as the kernel.
 * Secrets travel only CLI → plugin, once, and are never echoed back or logged.
 */

export interface FlowInfo {
  /** Credential record key, e.g. `llm-pi-ai/openai-codex`. */
  readonly key: string
  readonly label: string
  readonly methods: ReadonlyArray<{ readonly id: string, readonly label: string }>
}

export type SetupRequest =
  | { readonly id: number, readonly op: 'flows' }
  | { readonly id: number, readonly op: 'sign-in', readonly key: string, readonly method?: string }
  /** Stores a key (e.g. `TELEGRAM_BOT_TOKEN`) in the credential store through dsh. */
  | { readonly id: number, readonly op: 'set-key', readonly ref: string, readonly value: string }
  /** Which of these keys and records are configured; never their values. */
  | { readonly id: number, readonly op: 'status', readonly refs: readonly string[], readonly records: readonly string[] }

export type SetupAnswer =
  | { readonly op: 'answer', readonly promptId: number, readonly value: string }
  | { readonly op: 'decline', readonly promptId: number }

export type SetupMessage =
  | { readonly id: number, readonly ok: true, readonly result: unknown }
  | { readonly id: number, readonly ok: false, readonly error: string }
  | { readonly event: 'notice', readonly message: string, readonly url?: string, readonly code?: string }
  | {
    readonly event: 'prompt'
    readonly promptId: number
    readonly kind: 'text' | 'secret' | 'select'
    readonly message: string
    readonly options?: ReadonlyArray<{ readonly value: string, readonly label: string }>
  }

export type SignInResult = 'authorized' | 'cancelled'

export interface SetupStatus {
  readonly refs: Readonly<Record<string, boolean>>
  readonly records: Readonly<Record<string, boolean>>
}

/** Env var carrying the pipe name from the CLI to the plugin. */
export const SETUP_PIPE_ENV = 'DAEMON_SETUP_PIPE'

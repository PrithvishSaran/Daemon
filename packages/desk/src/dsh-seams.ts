/**
 * The narrow slice of dsh the Desk uses, typed here once. Shapes follow
 * `packages/experimental/webhook/src/session.ts` (session creation), `docs/subsystems/core.md`
 * (Agent), `docs/cookbook/adding-a-tool.md` (tools) and the superagent prototype's sessions.ts.
 * Keeping it in one file means a dsh change touches one place.
 */

export interface TextMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: ReadonlyArray<{ readonly type: 'text', readonly text: string }>
  readonly source: Readonly<Record<string, unknown>>
}

export interface ToolExecution {
  readonly callId: string
  readonly signal: AbortSignal
}

export interface RawTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>, exec: ToolExecution) => Promise<unknown>
}

export interface AgentContext {
  readonly tools: { register(tool: RawTool): () => void }
  readonly systemPrompt: {
    section(section: { name: string, order: number, interpolate: boolean, text: () => string }): () => void
    /** Dynamic runtime context, evaluated at assembly (dsh `packages/core/system-prompt`, `PromptContext`). */
    context(context: { name: string, order: number, interpolate: boolean, text: () => string }): () => void
  }
}

export interface Agent {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly session: unknown
  readonly ctx: AgentContext
  followup(message: TextMessage): void
  steer(message: TextMessage): void
}

export interface DshSeams {
  readonly agents: {
    get(sessionId: string): Agent | undefined
    create(options: {
      sessionId: string
      meta: { cwd: string, agentPreset: string }
      agentOptions?: { provider: string, model: string, reasoningEffort?: string }
      setup: (agentCtx: unknown) => Promise<void>
    }): Promise<{ agent: Agent, dispose(): Promise<void> }>
  }
  /** dsh-subagent's activation API (`docs/subsystems/subagent.md`), as memory Level 1 uses it. */
  readonly subagents: {
    startActivation(spec: {
      provider: string
      label: string
      delivery: 'parent' | 'caller'
      signal: AbortSignal
      childId: string
      parent: Agent
      agentPreset: string
      prompt: TextMessage['content']
      outputSchema: Record<string, unknown>
      /** Merged over the parent's options: an effort alone keeps the parent's provider and model. */
      agentOptions?: { reasoningEffort?: string }
    }): Promise<{ readonly result: Promise<{ stopReason: string, structured?: unknown, diagnostic?: string }>, dispose(): Promise<void> }>
  }
  readonly agentPresets: {
    resolve(id: string): Promise<{ id: string }>
    acquireScope(id: string): Promise<AsyncDisposable>
    mount(agentCtx: unknown, id: string): Promise<unknown>
  }
  readonly workspaceRegistry: { create(path: string): Promise<{ path: string, attachSession(sessionId: string): Promise<void> }> }
  readonly permissionPresets: { set(session: unknown, preset: string): void }
  readonly sessionController: {
    resolveAgent(sessionId: string): Promise<{ agent: Agent } | { error: unknown }>
    rename(request: { sessionId: string, title: string }): Promise<unknown>
  }
}

/**
 * The dsh events the Desk plugin listens on: the two answerer waterfalls (`approval/request` from
 * dsh-user-approval, `user-questions/request` from dsh-user-questions) and `session/event` for
 * metering. `on` returns a disposer.
 */
export interface HostEvents {
  on(event: 'approval/request', listener: ReturnType<typeof import('@daemon/gateway').approvalAnswerer>): () => void
  on(event: 'user-questions/request', listener: ReturnType<typeof import('@daemon/gateway').questionAnswerer>): () => void
  /** Every durable session event (`packages/core/session`); the Desk meters `assistant/message`. */
  on(event: 'session/event', listener: (session: { readonly id: string, readonly header: { readonly origin?: string } }, event: { readonly type: string, readonly seq: number, readonly data: unknown }) => void): () => void
}

/** The services the Desk plugin injects; the names must match `DshSeams`. */
export const DESK_INJECTS = ['agents', 'agentPresets', 'workspaceRegistry', 'permissionPresets', 'sessionController', 'subagents'] as const

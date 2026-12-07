import { createRequire } from 'node:module'
import type { BrowserContext } from 'playwright-core'

/**
 * Playwright's MCP server, run in this process against a browser context the service owns. No child
 * process and no port per session: one JSON-RPC pair in memory.
 */

export interface McpTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema: { readonly properties?: Record<string, unknown>, readonly required?: readonly string[] } & Record<string, unknown>
  readonly annotations?: Record<string, unknown>
}

export interface ToolResult {
  readonly content: readonly unknown[]
  readonly isError?: boolean
}

interface Rpc {
  readonly id?: number
  readonly result?: unknown
  readonly error?: { readonly message?: string }
}

interface Transport {
  onmessage?: (message: unknown) => void
  onclose?: () => void
  start(): Promise<void>
  close(): Promise<void>
  send(message: Rpc): Promise<void>
}

interface McpServer {
  connect(transport: Transport): Promise<void>
  close(): Promise<void>
}

type CreateConnection = (config: Record<string, unknown>, context: () => Promise<BrowserContext>) => Promise<McpServer>

const PROTOCOL_VERSION = '2025-03-26'

export class PlaywrightBridge {
  private readonly server: McpServer
  private readonly transport: Transport
  private readonly pending = new Map<number, { resolve: (value: unknown) => void, reject: (error: Error) => void }>()
  private nextId = 1

  private constructor(server: McpServer) {
    this.server = server
    this.transport = {
      start: async () => {},
      close: async () => {},
      send: async (message) => {
        if (message.id === undefined) return
        const waiter = this.pending.get(message.id)
        if (waiter === undefined) return
        this.pending.delete(message.id)
        if (message.error) waiter.reject(new Error(message.error.message ?? 'the browser tool failed'))
        else waiter.resolve(message.result)
      },
    }
  }

  /** `context` is asked for only when a tool first needs the page, so listing tools starts no browser. */
  static async open(context: () => Promise<BrowserContext>, outputDir: string): Promise<PlaywrightBridge> {
    const { createConnection } = createRequire(import.meta.url)('@playwright/mcp') as { createConnection: CreateConnection }
    // `isolated: false` makes Playwright use the context it is given; isolation comes from that context.
    const server = await createConnection({ browser: { isolated: false }, outputDir, imageResponses: 'allow', codegen: 'none' }, context)
    const bridge = new PlaywrightBridge(server)
    await server.connect(bridge.transport)
    await bridge.rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'daemon-browser', version: '1' } })
    bridge.transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return bridge
  }

  private rpc(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.transport.onmessage?.({ jsonrpc: '2.0', id, method, params })
    })
  }

  async listTools(): Promise<McpTool[]> {
    return (await this.rpc('tools/list', {}) as { tools: McpTool[] }).tools
  }

  call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    return this.rpc('tools/call', { name, arguments: args }) as Promise<ToolResult>
  }

  async close(): Promise<void> {
    for (const waiter of this.pending.values()) waiter.reject(new Error('the browser session closed'))
    this.pending.clear()
    await this.server.close().catch(() => {})
  }
}

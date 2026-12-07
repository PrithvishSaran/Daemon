import { randomUUID } from 'node:crypto'
import { resolvePaths } from '@daemon/contract'
import type { Context } from '@deepseek-ai/cordis'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { readEndpoint } from './paths.ts'

/**
 * Mounted in an agent preset, whose rows are built once per agent: each agent gets its own MCP
 * connection to the browser service, which costs no browser until its first browser tool call.
 */

export const name = 'daemon-browser-tools'
export const inject = ['tools']

const SERVER_NAME = 'browser'
/** dsh names an MCP server's tools `mcp__<server>__<tool>`. */
const TOOL_PREFIX = `mcp__${SERVER_NAME}__`
const BIND_TIMEOUT_MS = 2000

interface ExecuteSeam {
  on(event: 'tools/execute', listener: (exec: { name: string, agent?: { session: { id: string } } }, next: () => Promise<unknown>) => Promise<unknown>): () => void
}

/**
 * Tells the service which app chat this agent works for, before each browser call, so the session it
 * uses follows that chat and the chat's side panel can show it. The row runs in its agent's own
 * scope; the chat is read from the call itself all the same, so it is right whichever agent calls.
 */
function bindChats(ctx: Context, endpoint: { port: number, token: string }, agent: string): void {
  let bound = ''
  ;(ctx as unknown as ExecuteSeam).on('tools/execute', async (exec, next) => {
    const chat = exec.agent?.session.id
    if (exec.name.startsWith(TOOL_PREFIX) && chat !== undefined && chat !== bound) {
      await fetch(`http://127.0.0.1:${endpoint.port}/agent-chat`, {
        method: 'POST',
        headers: { 'authorization': `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, chat }),
        signal: AbortSignal.timeout(BIND_TIMEOUT_MS),
      }).then((res) => { if (res.ok) bound = chat }, () => {})
    }
    return next()
  })
}
/** Long enough for a first use that has to start Chromium, and for a login wait. */
const TOOL_TIMEOUT_MS = 6 * 60_000
const READY_TRIES = 40
const READY_WAIT_MS = 250

/** The service starts with the host, so right after a restart its address can take a moment to appear. */
async function endpointReady(osHome: string) {
  for (let tries = 0; tries < READY_TRIES; tries++) {
    const endpoint = readEndpoint(osHome)
    if (endpoint !== null) return endpoint
    await new Promise(resolve => setTimeout(resolve, READY_WAIT_MS))
  }
  return null
}

export async function apply(ctx: Context): Promise<void> {
  const endpoint = await endpointReady(resolvePaths().osHome)
  if (endpoint === null) {
    ctx.logger.warn('daemon browser: the service is not running; this session has no browser tools')
    return
  }
  const agent = randomUUID()
  bindChats(ctx, endpoint, agent)
  await ctx.plugin(McpClient, McpClient.Config({
    transport: 'streamable-http',
    serverName: SERVER_NAME,
    url: `http://127.0.0.1:${endpoint.port}/mcp`,
    headers: { 'authorization': `Bearer ${endpoint.token}`, 'x-daemon-caller': 'owner', 'x-daemon-agent': agent },
    toolCallTimeoutMs: TOOL_TIMEOUT_MS,
    failOnStartupError: false,
  }))
}

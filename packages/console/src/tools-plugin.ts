import { resolvePaths } from '@daemon/contract'
import { withReadOnly } from '@daemon/core'
import type { Context } from '@deepseek-ai/cordis'
import { kernelCall } from './api.ts'
import { CHANGE_TOOLS, type ConsoleTool, approvalReason, consoleTools } from './tools.ts'

/**
 * Mounted inside the `daemon` and Ops presets: gives the app's chat
 * daemon's tools. A change tool's call returns `ask` from dsh's `tools/pre-execute`, so the app
 * shows the owner the change (secrets masked) before it runs. In Full access the session's approval
 * policy is `never`, under which dsh rejects every ask unseen: there the call runs without asking,
 * as the owner chose, and its result still lists every value it changed.
 */

export const name = 'daemon-console-tools'
export const inject = ['tools']

interface ToolSeams {
  tools: { register(tool: ConsoleTool): () => void }
  on(event: 'tools/pre-execute', listener: (exec: { name: string, arguments: unknown, agent?: { session: unknown } }, next: () => Promise<Decision>) => Promise<Decision>): () => void
  get(name: 'approval'): { overrideOf(session: unknown): 'ask' | 'never' | undefined } | undefined
}

type Decision = { kind: 'allow' | 'cancel' } | { kind: 'deny', reason: string } | { kind: 'ask', reason?: string, displayReason?: { en: string } }

export function apply(ctx: Context): void {
  const { dbPath } = resolvePaths()
  const seams = ctx as unknown as ToolSeams
  const owner = () => {
    const row = withReadOnly(dbPath, db => db.prepare("SELECT person_id FROM persons WHERE class = 'owner'").get())
    if (!row) throw new Error('daemon has no owner yet: run setup\'s "Tell daemon who you are"')
    return String(row.person_id)
  }
  for (const tool of consoleTools(kernelCall(resolvePaths()), owner)) seams.tools.register(tool)
  seams.on('tools/pre-execute', async (exec, next) => {
    if (!(CHANGE_TOOLS as readonly string[]).includes(exec.name)) return next()
    if (exec.name === 'daemon_skill' && (exec.arguments as { action?: unknown } | null)?.action === 'preview') return next()
    // Later gates (plan mode, read-only) may still refuse; the owner is asked only about a call they allow.
    const decision = await next()
    if (decision.kind === 'deny' || decision.kind === 'cancel') return decision
    if (exec.agent !== undefined && seams.get('approval')?.overrideOf(exec.agent.session) === 'never') return decision
    const reason = approvalReason(exec.name, (exec.arguments ?? {}) as Record<string, unknown>)
    return { kind: 'ask', reason, displayReason: { en: reason } }
  })
}

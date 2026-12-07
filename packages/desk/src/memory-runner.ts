import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type DaemonPaths, resolveRoute } from '@daemon/contract'
import { readCurrentPolicy, withReadOnly } from '@daemon/core'
import type { MemoryRunner } from '@daemon/memory'
import { presetSetup } from './desk.ts'
import type { Agent, DshSeams } from './dsh-seams.ts'

/**
 * Runs memory Level 1's subagents on dsh. Under a live Desk the child is spawned
 * with only an effort, so it takes the Desk's provider and model, and caller delivery returns the
 * result to this code without notifying or waking the Desk. With no live Desk, a short-lived host
 * session on the owner's last Desk model stands in as the parent; it never runs a turn itself.
 */
export function memoryRunner(dsh: DshSeams, paths: DaemonPaths): MemoryRunner {
  return {
    async run(request, signal) {
      const anchor = request.parent ? null : await hostAnchor(dsh, paths, request.preset, request.effort)
      try {
        const activation = await dsh.subagents.startActivation({
          provider: 'spawn', label: 'memory', delivery: 'caller', signal, childId: request.childId,
          parent: (request.parent as Agent | null) ?? anchor!.agent, agentPreset: request.preset,
          prompt: [{ type: 'text', text: request.prompt }], outputSchema: request.outputSchema,
          agentOptions: { reasoningEffort: request.effort },
        })
        return await activation.result
      } finally {
        await anchor?.dispose()
      }
    },
    model: () => lastDeskModel(paths).model,
  }
}

async function hostAnchor(dsh: DshSeams, paths: DaemonPaths, presetId: string, effort: string): Promise<{ agent: Agent, dispose(): Promise<void> }> {
  const preset = await dsh.agentPresets.resolve(presetId)
  const scope = await dsh.agentPresets.acquireScope(preset.id)
  try {
    const dir = join(paths.osHome, 'memory')
    mkdirSync(dir, { recursive: true })
    const workspace = await dsh.workspaceRegistry.create(dir)
    const sessionId = `memory-host-${randomUUID()}`
    const made = await dsh.agents.create({
      sessionId,
      meta: { cwd: workspace.path, agentPreset: preset.id },
      agentOptions: { ...lastDeskModel(paths), reasoningEffort: effort },
      setup: presetSetup(dsh, preset.id),
    })
    await workspace.attachSession(sessionId)
    dsh.permissionPresets.set(made.agent.session, 'read-only')
    return made
  } finally {
    await scope[Symbol.asyncDispose]()
  }
}

/**
 * The owner's most recent Desk model: the model of the last metered Desk request,
 * which follows the model selector, on the Desk route's provider; else the Desk route itself. App
 * chats are metered as the Desk too, but whatever model a chat picked is not the Desk's.
 */
export function lastDeskModel(paths: DaemonPaths): { provider: string, model: string } {
  return withReadOnly(paths.dbPath, (db) => {
    const route = resolveRoute(readCurrentPolicy(db).policy, 'desk')
    const last = db.prepare("SELECT model FROM spend WHERE role = 'desk' AND request_id LIKE 'desk-%' ORDER BY seq DESC LIMIT 1").get()
    return { provider: route.provider, model: last ? String(last.model) : route.model }
  })
}

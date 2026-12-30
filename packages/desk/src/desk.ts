import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type DaemonPaths, type DeskRoute, type HostTrigger, type MemoryPolicy, resolveRoute } from '@daemon/contract'
import { type KernelClient, readCurrentPolicy, withReadOnly } from '@daemon/core'
import { type Deriver, type MemoryRunner, askTool, contextBlock, memoryTools } from '@daemon/memory'
import { chatRules, chatRulesBlock, ruleProposeTool } from './house-rules.ts'
import { serviceTools } from './service-tools.ts'
import { bookTools, openEntries, renderBook } from './book.ts'
import { proposeEditTool } from './propose-edit.ts'
import { selfTools } from './self-tools.ts'
import { ticketTools } from './ticket-tools.ts'
import type { Agent, DshSeams, TextMessage } from './dsh-seams.ts'
import { deskRules } from './prompt.ts'
import { type TailLine, renderMessage, sourceOf } from './render.ts'
import { type CurrentMessage, replyTool } from './reply-tool.ts'

export const DESK_PRESET = 'daemon-desk'

export interface DeskLevel1 {
  readonly deriver: Deriver
  readonly runner: MemoryRunner
  readonly policy: () => MemoryPolicy['level1']
}

/**
 * The `setup` for a new Desk session: mount the preset. dsh calls `.commit()` on whatever `setup`
 * resolves to (agent-loop `index.ts:629–631`), so this must resolve to nothing, not to the preset.
 */
export function presetSetup(dsh: Pick<DshSeams, 'agentPresets'>, presetId: string): (agentCtx: unknown) => Promise<void> {
  return async (agentCtx) => {
    await dsh.agentPresets.mount(agentCtx, presetId)
  }
}

/** How much earlier conversation a freshly rotated Desk sees (≤ 2,500 tokens). */
const TAIL_MAX_CHARS = 10_000
const TAIL_MAX_LINES = 30

/**
 * The conversation lane: each explicit message goes to its Desk session, a dsh session
 * per conversation burst. The kernel decides which session (`desk.route`); this class creates,
 * reopens and equips sessions, and hands them the message.
 */
export class Desk {
  private readonly dsh: DshSeams
  private readonly kernel: KernelClient
  private readonly paths: DaemonPaths
  private readonly equipped = new WeakSet<Agent>()
  private readonly current = new Map<string, CurrentMessage>()
  /** Requests already answered by an edit proposal or a Ticket ack: the reply tool sends nothing more for them. */
  private readonly answered = new Set<string>()

  /** Memory Level 1: the deriver watches the owner's Desk sessions; `memory_ask` runs on the runner. */
  private readonly level1: DeskLevel1 | undefined

  constructor(dsh: DshSeams, kernel: KernelClient, paths: DaemonPaths, level1?: DeskLevel1) {
    this.dsh = dsh
    this.kernel = kernel
    this.paths = paths
    this.level1 = level1
  }

  /** The message a Desk session is working on: what the chat answerers ask about. */
  currentFor(agentId: string): CurrentMessage | undefined {
    return this.current.get(agentId)
  }

  /** Handles one claimed Trigger; the caller marks it delivered once this resolves. */
  async handle(trigger: HostTrigger): Promise<void> {
    const route = await this.kernel.call('desk.route', { triggerId: trigger.triggerId })
    const agent = await this.agentFor(route, trigger)
    this.current.set(agent.id, { threadId: trigger.threadId, triggerId: trigger.triggerId, envelopeId: trigger.envelopeId })
    const tail = route.fresh && route.rotation > 1 ? this.tail(trigger.threadId, trigger.envelopeId) : []
    const book = route.fresh && trigger.personId ? this.bookView(trigger.personId) : []
    const message: TextMessage = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: renderMessage(trigger, tail, book) }],
      source: sourceOf(trigger),
    }
    // A busy Desk takes the message at its next step; an idle one starts a turn.
    if (agent.status === 'running') agent.steer(message)
    else agent.followup(message)
  }

  private async agentFor(route: DeskRoute, trigger: HostTrigger): Promise<Agent> {
    const live = this.dsh.agents.get(route.sessionId)
    if (live) return this.equip(live, trigger)
    // Even a "fresh" route may already have its session: an earlier attempt for this Trigger can
    // have created it before failing, so resolve before creating.
    const resolved = await this.dsh.sessionController.resolveAgent(route.sessionId)
    if ('agent' in resolved) return this.equip(resolved.agent, trigger)
    return this.equip(await this.create(route, trigger), trigger)
  }

  private async create(route: DeskRoute, trigger: HostTrigger): Promise<Agent> {
    const preset = await this.dsh.agentPresets.resolve(DESK_PRESET)
    const scope = await this.dsh.agentPresets.acquireScope(preset.id)
    try {
      const dir = join(this.paths.osHome, 'desk')
      mkdirSync(dir, { recursive: true })
      const workspace = await this.dsh.workspaceRegistry.create(dir)
      const { policy } = withReadOnly(this.paths.dbPath, readCurrentPolicy)
      const { provider, model, effort } = resolveRoute(policy, 'desk')
      const { agent } = await this.dsh.agents.create({
        sessionId: route.sessionId,
        meta: { cwd: workspace.path, agentPreset: preset.id },
        agentOptions: { provider, model, ...effort ? { reasoningEffort: effort } : {} },
        setup: presetSetup(this.dsh, preset.id),
      })
      await workspace.attachSession(route.sessionId)
      this.dsh.permissionPresets.set(agent.session, 'read-only')
      await this.dsh.sessionController.rename({ sessionId: route.sessionId, title: `Desk · ${trigger.threadId} · ${route.rotation}` })
      return agent
    } finally {
      await scope[Symbol.asyncDispose]()
    }
  }

  /**
   * Gives a session its tools and the Desk rules, once per live agent (they unwind with it). A Desk
   * is one Person's, so the first Trigger decides: only the owner's Desk gets memory.
   */
  private equip(agent: Agent, trigger: HostTrigger): Agent {
    if (this.equipped.has(agent)) return agent
    this.equipped.add(agent)
    const gateway = withReadOnly(this.paths.dbPath, db => readCurrentPolicy(db).policy.gateway)
    const current = () => this.current.get(agent.id)
    const owner = trigger.senderClass === 'owner' && trigger.personId !== null
    const memory = owner
    const editableRepos = owner ? gateway.edits.editableRepos : []
    agent.ctx.tools.register(replyTool(this.kernel, current, id => this.answered.has(id)))
    for (const tool of bookTools(this.kernel, current)) agent.ctx.tools.register(tool)
    for (const tool of ticketTools(this.kernel, current, id => this.answered.add(id))) agent.ctx.tools.register(tool)
    agent.ctx.systemPrompt.section({ name: 'daemon-desk', order: 9000, interpolate: false, text: () => deskRules(gateway.wordCaps, { memory, owner, editableRepos }) })
    if (editableRepos.length > 0) {
      agent.ctx.tools.register(proposeEditTool(this.kernel, current, () => this.editableRepos(), id => this.answered.add(id)))
    }
    if (owner) {
      for (const tool of selfTools(this.kernel, trigger.personId!, current, id => this.answered.add(id))) agent.ctx.tools.register(tool)
      agent.ctx.tools.register(ruleProposeTool(this.kernel, current, id => this.answered.add(id)))
      for (const tool of serviceTools(this.kernel, current, id => this.answered.add(id))) agent.ctx.tools.register(tool)
      // Chat house rules are frozen for the session (cache-stable) and recorded once as its exposure.
      const rules = this.chatRules()
      if (rules.length > 0) {
        void this.kernel.call('rules.deskShown', { sessionId: agent.id, ruleIds: rules.map(r => r.ruleId) }).catch(() => {})
        const block = chatRulesBlock(rules)
        agent.ctx.systemPrompt.context({ name: 'daemon-house-rules', order: 9050, interpolate: false, text: () => block })
      }
    }
    if (memory) {
      const personId = trigger.personId!
      for (const tool of memoryTools({ dbPath: this.paths.dbPath, personId, label: 'owner', kernel: this.kernel, triggerId: () => current()?.triggerId })) {
        agent.ctx.tools.register(tool)
      }
      // The card and pinned facts only: they change rarely, so the slot stays cache-stable.
      agent.ctx.systemPrompt.context({ name: 'daemon-memory', order: 9100, interpolate: false, text: () => this.memoryContext(personId) })
      const sessionId = agent.id
      const live = () => this.dsh.agents.get(sessionId)
      if (this.level1) {
        const { deriver, runner, policy } = this.level1
        deriver.watch(agent.id, personId, live, () => live()?.status === 'idle')
        agent.ctx.tools.register(askTool({ kernel: this.kernel, runner, policy, dbPath: this.paths.dbPath, personId, label: 'owner', parent: live }))
      }
    }
    return agent
  }

  private editableRepos(): readonly string[] {
    return withReadOnly(this.paths.dbPath, db => readCurrentPolicy(db).policy.gateway.edits.editableRepos)
  }

  private chatRules(): Array<{ ruleId: string, text: string }> {
    try {
      return withReadOnly(this.paths.dbPath, chatRules)
    } catch {
      return []
    }
  }

  private memoryContext(personId: string): string {
    try {
      return withReadOnly(this.paths.dbPath, db => contextBlock(db, personId, 'owner'))
    } catch {
      // os.db locked or unreadable → this turn has no memory block.
      return ''
    }
  }

  private bookView(personId: string): string[] {
    return withReadOnly(this.paths.dbPath, db => renderBook(openEntries(db, personId)))
  }

  /** The delivered conversation on this Thread before `beforeEnvelope`, oldest first, within budget. */
  private tail(threadId: string, beforeEnvelope: string): TailLine[] {
    return withReadOnly(this.paths.dbPath, (db) => {
      const rows = db.prepare(`
        SELECT 'person' AS who, text, received_at AS at FROM envelopes
          WHERE thread_id = :thread AND envelope_id != :before AND text != ''
        UNION ALL
        SELECT 'daemon' AS who, o.text, r.delivered_at AS at FROM outbox_items o JOIN delivery_receipts r ON r.item_id = o.item_id
          WHERE o.thread_id = :thread
        ORDER BY at DESC LIMIT :limit
      `).all({ thread: threadId, before: beforeEnvelope, limit: TAIL_MAX_LINES })
      const lines: TailLine[] = []
      let chars = 0
      for (const row of rows) {
        chars += String(row.text).length
        if (chars > TAIL_MAX_CHARS) break
        lines.unshift({ from: row.who === 'daemon' ? 'daemon' : 'person', text: String(row.text), at: String(row.at) })
      }
      return lines
    })
  }
}

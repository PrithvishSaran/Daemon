import type { DatabaseSync } from 'node:sqlite'
import type { ConversationKind, GatewayPolicy, SenderClass } from '@daemon/contract'
import { type GateDecision, gate } from './gate.ts'

/** A Trigger joined with what the gate and its effects need. */
export interface TriggerView {
  readonly triggerId: string
  readonly envelopeId: string
  readonly threadId: string
  readonly accountId: string
  readonly senderClass: SenderClass
  readonly addressed: boolean
  readonly conversationKind: ConversationKind
  readonly commandName: string | null
  readonly webhook: string | null
}

export interface GatedTrigger {
  readonly trigger: TriggerView
  readonly decision: GateDecision
  /** The live Ticket the gate saw on the Thread, if any. */
  readonly ticketId: string | null
}

/** Runs the gate on stored Triggers and records each decision on its Trigger. */
export class TriggerGate {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  /** The newest live Ticket on a Thread (gate rows 3, 4, 6), or null. */
  private readonly liveTicket: (threadId: string) => string | null

  constructor(db: DatabaseSync, now: () => Date = () => new Date(), liveTicket: (threadId: string) => string | null = () => null) {
    this.db = db
    this.now = now
    this.liveTicket = liveTicket
  }

  /** Gates one Trigger; returns `null` if it was already decided (so replay never gates twice). */
  run(triggerId: string, context: { policy: GatewayPolicy['gate'], policyRevision: number, paused: boolean }): GatedTrigger | null {
    const trigger = this.view(triggerId)
    if (!trigger) return null
    const ticketId = this.liveTicket(trigger.threadId)
    const decision = gate({
      senderClass: trigger.senderClass,
      addressed: trigger.addressed,
      conversationKind: trigger.conversationKind,
      liveTicket: ticketId !== null,
      paused: context.paused,
      isCommand: trigger.commandName !== null,
      webhook: trigger.webhook,
    }, context.policy)
    const updated = this.db.prepare(`
      UPDATE triggers SET gate_result = ?, gate_row = ?, policy_revision = ?, decided_at = ?
      WHERE trigger_id = ? AND gate_result IS NULL
    `).run(decision.result, decision.row, context.policyRevision, this.now().toISOString(), triggerId)
    return updated.changes === 1 ? { trigger, decision, ticketId } : null
  }

  /** Triggers the gate never saw, oldest first: what boot replay must run. */
  undecided(): string[] {
    return this.db.prepare('SELECT trigger_id FROM triggers WHERE gate_result IS NULL ORDER BY created_at, trigger_id')
      .all().map(row => String(row.trigger_id))
  }

  private view(triggerId: string): TriggerView | null {
    const row = this.db.prepare(`
      SELECT t.trigger_id, t.envelope_id, t.thread_id, t.account_id, t.sender_class, e.addressed, th.kind, e.command_name, e.webhook
      FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id JOIN threads th ON th.thread_id = t.thread_id
      WHERE t.trigger_id = ? AND t.gate_result IS NULL
    `).get(triggerId)
    if (!row) return null
    return {
      triggerId: String(row.trigger_id),
      envelopeId: String(row.envelope_id),
      threadId: String(row.thread_id),
      accountId: String(row.account_id),
      senderClass: row.sender_class as SenderClass,
      addressed: row.addressed === 1,
      conversationKind: row.kind as ConversationKind,
      commandName: row.command_name === null ? null : String(row.command_name),
      webhook: row.webhook === null ? null : String(row.webhook),
    }
  }
}

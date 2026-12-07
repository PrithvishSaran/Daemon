import type { DatabaseSync } from 'node:sqlite'
import { BatonFlushSchema, type BatonHandoff, BatonHandoffSchema, BatonProgressSchema, type BatonView, type CampaignView } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import { type Campaign, CampaignRefused } from '../tickets/campaign.ts'
import type { Tickets } from '../tickets/tickets.ts'

/**
 * The baton as the kernel keeps it: workers *propose* through schema-checked
 * calls; nothing malformed or oversized is stored. A campaign's contract and task ledger live in
 * `Campaign`; a worker can propose a contract and add tasks or evidence, never set `passes`.
 */

const MAX_PROGRESS_PER_TICKET = 500
const PROGRESS_TAIL = 20

export class BatonRefused extends Error {
  readonly code: 'invalid' | 'full' | 'conflict'

  constructor(code: BatonRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

export class Baton {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly tickets: Tickets
  private readonly campaign: Campaign
  private readonly resetAfter: () => number
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, tickets: Tickets, campaign: Campaign, resetAfter: () => number, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.tickets = deps.tickets
    this.campaign = deps.campaign
    this.resetAfter = deps.resetAfter
    this.now = deps.now
  }

  read(ticketId: string): BatonView {
    const view = this.tickets.view(ticketId)
    const tail = this.db.prepare('SELECT text FROM baton_progress WHERE ticket_id = ? ORDER BY seq DESC LIMIT ?').all(ticketId, PROGRESS_TAIL)
    return {
      ticketId,
      title: view.title,
      scope: view.mandate.scope,
      criteria: view.criteria,
      inbox: this.tickets.unseen(ticketId),
      progressTail: tail.map(r => String(r.text)).reverse(),
      lastHandoff: this.lastHandoff(ticketId),
      memoryFlush: this.flushOf(ticketId),
      ...view.class === 'campaign' ? this.campaignView(ticketId) : {},
    }
  }

  /** A campaign leg's ritual input (`campaign.view`). */
  campaignRitual(ticketId: string): CampaignView {
    const view = this.read(ticketId)
    return { contract: view.contract ?? null, tasks: [...view.tasks ?? []], progressTail: [...view.progressTail], lastHandoff: view.lastHandoff, memoryFlush: view.memoryFlush }
  }

  private campaignView(ticketId: string): Pick<BatonView, 'contract' | 'tasks'> {
    const contract = this.campaign.contract(ticketId)
    return { contract: contract && { rev: contract.rev, signed: contract.signed, body: contract.body }, tasks: this.campaign.tasks(ticketId) }
  }

  /** `baton_contract_propose`, `baton_task_add`, `baton_task_evidence`: campaign proposals, refused and ledgered when malformed. */
  propose(ticketId: string, leg: number, call: 'contract' | 'task' | 'evidence', input: unknown): object {
    try {
      if (call === 'contract') return this.campaign.proposeContract(ticketId, leg, input)
      if (call === 'task') return this.campaign.addTask(ticketId, leg, input, this.campaign.contract(ticketId)?.signed ? 'worker' : 'planner')
      return this.campaign.taskEvidence(ticketId, input)
    } catch (error) {
      if (!(error instanceof CampaignRefused)) throw error
      if (error.code === 'full') throw new BatonRefused('full', error.message)
      if (error.code === 'signed') throw new BatonRefused('conflict', error.message)
      throw this.refuse(ticketId, call, error.message)
    }
  }

  progress(ticketId: string, leg: number, input: unknown): { seq: number } {
    const parsed = BatonProgressSchema.safeParse(input)
    if (!parsed.success) throw this.refuse(ticketId, 'progress', parsed.error.message)
    const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM baton_progress WHERE ticket_id = ?').get(ticketId)!.n)
    if (count >= MAX_PROGRESS_PER_TICKET) throw new BatonRefused('full', `the progress log already holds ${count} entries`)
    const result = this.db.prepare('INSERT INTO baton_progress (ticket_id, leg, text, at) VALUES (?, ?, ?, ?)').run(ticketId, leg, parsed.data.text, this.now().toISOString())
    return { seq: Number(result.lastInsertRowid) }
  }

  /** The leg's handoff; a later one in the same leg replaces it until the relay ends the leg. */
  handoff(ticketId: string, leg: number, input: unknown): { stored: true } {
    const parsed = BatonHandoffSchema.safeParse(input)
    if (!parsed.success) throw this.refuse(ticketId, 'handoff', parsed.error.message)
    this.db.prepare(`
      INSERT INTO baton_handoffs (ticket_id, leg, handoff, at) VALUES (?, ?, ?, ?)
      ON CONFLICT (ticket_id, leg) DO UPDATE SET handoff = excluded.handoff, at = excluded.at
    `).run(ticketId, leg, JSON.stringify(parsed.data), this.now().toISOString())
    return { stored: true }
  }

  /**
   * The context keeper's report from the child: one compaction in this leg. `reset`
   * says the leg has now compacted `resetAfterCompactions` times and must hand off.
   */
  compacted(ticketId: string, leg: number): { count: number, reset: boolean } {
    this.db.prepare('INSERT INTO baton_compactions (ticket_id, leg, at) VALUES (?, ?, ?)').run(ticketId, leg, this.now().toISOString())
    const count = this.compactions(ticketId, leg)
    return { count, reset: count >= this.resetAfter() }
  }

  compactions(ticketId: string, leg: number): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM baton_compactions WHERE ticket_id = ? AND leg = ?').get(ticketId, leg)!.n)
  }

  /** `baton_flush`: replaces the Ticket's memory flush. */
  flush(ticketId: string, leg: number, input: unknown): { stored: true } {
    const parsed = BatonFlushSchema.safeParse(input)
    if (!parsed.success) throw this.refuse(ticketId, 'flush', parsed.error.message)
    this.db.prepare(`
      INSERT INTO baton_flushes (ticket_id, leg, text, at) VALUES (?, ?, ?, ?)
      ON CONFLICT (ticket_id) DO UPDATE SET leg = excluded.leg, text = excluded.text, at = excluded.at
    `).run(ticketId, leg, parsed.data.text, this.now().toISOString())
    return { stored: true }
  }

  private flushOf(ticketId: string): string | null {
    const row = this.db.prepare('SELECT text FROM baton_flushes WHERE ticket_id = ?').get(ticketId)
    return row ? String(row.text) : null
  }

  handoffOf(ticketId: string, leg: number): BatonHandoff | null {
    const row = this.db.prepare('SELECT handoff FROM baton_handoffs WHERE ticket_id = ? AND leg = ?').get(ticketId, leg)
    return row ? BatonHandoffSchema.parse(JSON.parse(String(row.handoff))) : null
  }

  private lastHandoff(ticketId: string): BatonHandoff | null {
    const row = this.db.prepare('SELECT handoff FROM baton_handoffs WHERE ticket_id = ? ORDER BY leg DESC LIMIT 1').get(ticketId)
    return row ? BatonHandoffSchema.parse(JSON.parse(String(row.handoff))) : null
  }

  private refuse(ticketId: string, call: string, detail: string): BatonRefused {
    this.ledger.append({ kind: 'baton.refused', actor: 'kernel', subject: ticketId, data: { call, detail: detail.slice(0, 1000) } })
    return new BatonRefused('invalid', `baton_${call} refused: ${detail.slice(0, 500)}`)
  }
}

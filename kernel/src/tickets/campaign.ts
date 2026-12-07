import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  type BatonContract, BatonContractSchema, type BatonTask, BatonTaskAddSchema, BatonTaskEvidenceSchema,
} from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'

/**
 * A campaign's contract and task ledger, kept by the kernel. Workers propose through
 * the baton RPC; nothing here lets a worker set `passes` (only `markPassing`, called by the checker
 * path with a check id, and the table trigger refuses any other writer). A signed contract is frozen.
 */

export class CampaignRefused extends Error {
  readonly code: 'invalid' | 'signed' | 'no-task' | 'not-campaign' | 'full'

  constructor(code: CampaignRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

const MAX_TASKS = 200

export interface StoredContract {
  readonly rev: number
  readonly body: BatonContract
  readonly sha256: string
  readonly signed: boolean
}

export class Campaign {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, now: () => Date) {
    this.db = db
    this.now = now
  }

  isCampaign(ticketId: string): boolean {
    return this.db.prepare("SELECT 1 FROM tickets WHERE ticket_id = ? AND class = 'campaign'").get(ticketId) !== undefined
  }

  /** The newest contract revision, signed or not. */
  contract(ticketId: string): StoredContract | null {
    const row = this.db.prepare('SELECT rev, contract, sha256, signed_at FROM baton_contracts WHERE ticket_id = ? ORDER BY rev DESC LIMIT 1').get(ticketId)
    if (!row) return null
    return { rev: Number(row.rev), body: BatonContractSchema.parse(JSON.parse(String(row.contract))), sha256: String(row.sha256), signed: row.signed_at !== null }
  }

  /** The planner's proposal replaces an unsigned revision; once signed, a change needs a new contract revision. */
  proposeContract(ticketId: string, leg: number, input: unknown): { rev: number, sha256: string } {
    this.assertCampaign(ticketId)
    const parsed = BatonContractSchema.safeParse(input)
    if (!parsed.success) throw new CampaignRefused('invalid', parsed.error.message)
    const ids = parsed.data.criteria.map(c => c.id)
    if (new Set(ids).size !== ids.length) throw new CampaignRefused('invalid', 'criterion ids must be unique')
    return transaction(this.db, () => {
      const current = this.contract(ticketId)
      if (current?.signed) throw new CampaignRefused('signed', `contract revision ${current.rev} is signed and frozen`)
      const rev = current?.rev ?? 1
      const text = JSON.stringify(parsed.data)
      const sha256 = createHash('sha256').update(text).digest('hex')
      this.db.prepare(`
        INSERT INTO baton_contracts (ticket_id, rev, contract, sha256, proposed_leg, proposed_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (ticket_id, rev) DO UPDATE SET contract = excluded.contract, sha256 = excluded.sha256, proposed_leg = excluded.proposed_leg, proposed_at = excluded.proposed_at
      `).run(ticketId, rev, text, sha256, leg, this.now().toISOString())
      return { rev, sha256 }
    })
  }

  /** Freezes the newest revision; its hash is what the checker reviewed. */
  sign(ticketId: string, rev: number, sha256: string, checkId: string): void {
    const changed = this.db.prepare('UPDATE baton_contracts SET signed_at = ?, signed_by = ? WHERE ticket_id = ? AND rev = ? AND sha256 = ? AND signed_at IS NULL')
      .run(this.now().toISOString(), `check:${checkId}`, ticketId, rev, sha256).changes
    if (changed !== 1) throw new CampaignRefused('invalid', `contract revision ${rev} changed after the checker read it`)
  }

  addTask(ticketId: string, leg: number, input: unknown, source: BatonTask['source']): { taskId: string } {
    this.assertCampaign(ticketId)
    const parsed = BatonTaskAddSchema.safeParse(input)
    if (!parsed.success) throw new CampaignRefused('invalid', parsed.error.message)
    return transaction(this.db, () => {
      const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM baton_tasks WHERE ticket_id = ?').get(ticketId)!.n)
      if (count >= MAX_TASKS) throw new CampaignRefused('full', `the ledger already holds ${count} tasks`)
      const taskId = `t${count + 1}`
      this.db.prepare(`
        INSERT INTO baton_tasks (ticket_id, task_id, title, priority, criteria, source, added_leg, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ticketId, taskId, parsed.data.title, parsed.data.priority, JSON.stringify(parsed.data.criteria), source, leg, this.now().toISOString())
      return { taskId }
    })
  }

  taskEvidence(ticketId: string, input: unknown): { taskId: string } {
    this.assertCampaign(ticketId)
    const parsed = BatonTaskEvidenceSchema.safeParse(input)
    if (!parsed.success) throw new CampaignRefused('invalid', parsed.error.message)
    const changed = this.db.prepare('UPDATE baton_tasks SET evidence = ? WHERE ticket_id = ? AND task_id = ?')
      .run(JSON.stringify(parsed.data.evidence), ticketId, parsed.data.taskId).changes
    if (changed !== 1) throw new CampaignRefused('no-task', `no task ${parsed.data.taskId}`)
    return { taskId: parsed.data.taskId }
  }

  /** Highest priority first, then oldest. */
  tasks(ticketId: string): BatonTask[] {
    return this.db.prepare('SELECT * FROM baton_tasks WHERE ticket_id = ? ORDER BY priority, rowid').all(ticketId).map(r => ({
      taskId: String(r.task_id),
      title: String(r.title),
      priority: Number(r.priority),
      criteria: JSON.parse(String(r.criteria)) as string[],
      passes: r.passes === 1,
      evidence: JSON.parse(String(r.evidence)) as string[],
      source: String(r.source) as BatonTask['source'],
    }))
  }

  /** The checker path only: every open task passes under this check. */
  markPassing(ticketId: string, checkId: string): number {
    return Number(this.db.prepare('UPDATE baton_tasks SET passes = 1, checked_by = ?, checked_at = ? WHERE ticket_id = ? AND passes = 0')
      .run(`check:${checkId}`, this.now().toISOString(), ticketId).changes)
  }

  private assertCampaign(ticketId: string): void {
    if (!this.isCampaign(ticketId)) throw new CampaignRefused('not-campaign', 'only campaign Tickets have a contract and a task ledger')
  }
}

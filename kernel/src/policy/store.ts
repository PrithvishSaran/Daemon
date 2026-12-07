import type { DatabaseSync } from 'node:sqlite'
import { type Policy, PolicySchema } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import type { Ledger } from '../ledger.ts'
import { DEFAULT_POLICY } from './defaults.ts'

export interface PolicyRevision {
  readonly revision: number
  readonly author: string
  readonly reason: string
  readonly createdAt: string
  readonly policy: Policy
}

/** Versioned Policy: every edit is a new immutable revision, recorded in the ledger. */
export class PolicyStore {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date
  private readonly listeners: Array<(from: number, to: number) => void> = []

  constructor(db: DatabaseSync, ledger: Ledger, now: () => Date = () => new Date()) {
    this.db = db
    this.ledger = ledger
    this.now = now
  }

  /** Writes revision 1 from the defaults when the store is empty. */
  ensureSeeded(): void {
    if (this.latestRevisionNumber() === 0) this.propose(DEFAULT_POLICY, 'install', 'initial policy')
  }

  current(): PolicyRevision {
    const revision = this.latestRevisionNumber()
    if (revision === 0) throw new Error('no policy revision yet')
    return this.get(revision)
  }

  get(revision: number): PolicyRevision {
    const row = this.db.prepare('SELECT revision, author, reason, created_at, document FROM policy_revisions WHERE revision = ?')
      .get(revision)
    if (!row) throw new Error(`policy revision ${revision} does not exist`)
    return {
      revision: Number(row.revision),
      author: String(row.author),
      reason: String(row.reason),
      createdAt: String(row.created_at),
      policy: PolicySchema.parse(JSON.parse(String(row.document))),
    }
  }

  propose(policy: Policy, author: string, reason: string): number {
    const document = JSON.stringify(PolicySchema.parse(policy))
    const revision = transaction(this.db, () => {
      const revision = this.latestRevisionNumber() + 1
      this.db.prepare('INSERT INTO policy_revisions (revision, author, reason, created_at, document) VALUES (?, ?, ?, ?, ?)')
        .run(revision, author, reason, this.now().toISOString(), document)
      this.ledger.append({ kind: 'policy.revision', actor: author, subject: `policy:${revision}`, data: { reason } })
      return revision
    })
    // After the revision is stored: a listener's failure is recorded and never undoes the revision.
    for (const listener of this.listeners) {
      try {
        if (revision > 1) listener(revision - 1, revision)
      } catch (error) {
        this.ledger.append({ kind: 'policy.listener-failed', actor: 'kernel', subject: `policy:${revision}`, data: { error: String(error).slice(0, 500) } })
      }
    }
    return revision
  }

  /** Called with the previous and the new revision number after each revision is stored. */
  onRevision(listener: (from: number, to: number) => void): void {
    this.listeners.push(listener)
  }

  private latestRevisionNumber(): number {
    const row = this.db.prepare('SELECT MAX(revision) AS r FROM policy_revisions').get() as { r: number | null }
    return row.r ?? 0
  }
}

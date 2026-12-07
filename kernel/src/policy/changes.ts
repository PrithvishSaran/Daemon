import type { DatabaseSync } from 'node:sqlite'
import { type Policy, PolicySchema } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import { deepMerge } from './inbox.ts'
import type { PolicyStore } from './store.ts'

/**
 * Policy changes from chat. The owner's Desk proposes a partial Policy (the same shape as
 * `policy/pending.yaml`); the kernel merges it onto the current revision, validates it, and sends
 * the owner every changed setting as `path: old → new` with Apply / Discard buttons. Nothing changes
 * until the owner presses Apply; then the stored patch (not anything the model says later) is merged
 * onto the Policy as it is at that moment and stored as a new revision, author `owner-button`.
 * The owner's own change from the daemon app (Settings > Daemon, or the console agent after dsh's
 * approval prompt) skips the buttons: `apply` runs the same checks and stores it at once.
 */

export class PolicyChangeRefused extends Error {}

export interface ProposedChange {
  readonly changeId: string
  readonly threadId: string
  readonly envelopeId: string
  readonly text: string
  readonly buttons: Array<{ id: string, label: string }>
}

/** Settings no chat proposal may touch: model prices and routes decide spend and are owner-file only. */
const FILE_ONLY = ['models', 'quota']

export class PolicyChanges {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly store: PolicyStore
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, ledger: Ledger, store: PolicyStore, now: () => Date }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.store = deps.store
    this.now = deps.now
  }

  propose(input: { triggerId: string, patch: Record<string, unknown>, summary: string }): ProposedChange {
    const trigger = this.db.prepare('SELECT thread_id, envelope_id, sender_class FROM triggers WHERE trigger_id = ?').get(input.triggerId)
    if (!trigger || trigger.sender_class !== 'owner') throw new PolicyChangeRefused('only the owner can change settings')
    const { revision, diff } = this.plan(input.patch)
    const changeId = uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)
    this.db.prepare(`
      INSERT INTO policy_changes (change_id, trigger_id, thread_id, summary, patch, base_revision, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?)
    `).run(changeId, input.triggerId, String(trigger.thread_id), input.summary, JSON.stringify(input.patch), revision, this.now().toISOString())
    this.ledger.append({ kind: 'policy.change-proposed', actor: 'desk', subject: changeId, data: { paths: diff.map(d => d.path) } })
    return {
      changeId,
      threadId: String(trigger.thread_id),
      envelopeId: String(trigger.envelope_id),
      text: [`Settings change: ${input.summary}`, ...diff.map(d => `- ${d.path}: ${show(d.from)} → ${show(d.to)}`), 'Apply it?'].join('\n'),
      buttons: [{ id: `p:${changeId}:apply`, label: 'Apply' }, { id: `p:${changeId}:discard`, label: 'Discard' }],
    }
  }

  /** The owner's own change, applied at once: a new revision by `actor`, and every changed value as `path: old → new`. */
  apply(input: { patch: Record<string, unknown>, summary: string, actor: string }): { revision: number, text: string } {
    const { merged, diff } = this.plan(input.patch)
    const revision = this.store.propose(merged, input.actor, `app: ${input.summary}`.slice(0, 300))
    this.ledger.append({ kind: 'policy.change-applied', actor: input.actor, subject: String(revision), data: { paths: diff.map(d => d.path) } })
    return { revision, text: [`Applied: settings are now at revision ${revision}.`, ...diff.map(d => `- ${d.path}: ${show(d.from)} → ${show(d.to)}`)].join('\n') }
  }

  /** Merges a partial Policy onto the current revision; refuses file-only sections, an invalid result, or no change. */
  private plan(patch: Record<string, unknown>): { revision: number, merged: Policy, diff: Array<{ path: string, from: unknown, to: unknown }> } {
    const blocked = Object.keys(patch).filter(k => FILE_ONLY.includes(k))
    if (blocked.length > 0) throw new PolicyChangeRefused(`${blocked.join(', ')} can only be changed in policy/pending.yaml`)
    const { revision, policy } = this.store.current()
    const merged = PolicySchema.safeParse(deepMerge(policy, patch))
    if (!merged.success) throw new PolicyChangeRefused(`not a valid Policy: ${merged.error.issues.slice(0, 3).map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
    const diff = changes(policy, merged.data)
    if (diff.length === 0) throw new PolicyChangeRefused('that changes nothing; the settings already have those values')
    return { revision, merged: merged.data, diff }
  }

  linkOutboxItem(changeId: string, itemId: string): void {
    this.db.prepare('UPDATE policy_changes SET outbox_item_id = ? WHERE change_id = ?').run(itemId, changeId)
  }

  /** An Apply or Discard press: only the owner decides, once. Null when the press is not about a settings change. */
  press(buttonArgs: string, senderClass: string, actor: string): { changeId: string, text: string } | 'ignored' | null {
    const m = /^p:([0-9a-f]{12}):(apply|discard)$/.exec(buttonArgs)
    if (!m) return null
    const [, changeId, action] = m as unknown as [string, string, 'apply' | 'discard']
    if (senderClass !== 'owner') {
      this.ledger.append({ kind: 'policy.change-refused', actor, subject: changeId, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    const row = this.db.prepare('SELECT summary, patch, state FROM policy_changes WHERE change_id = ?').get(changeId)
    if (!row || row.state !== 'proposed') return 'ignored'
    const at = this.now().toISOString()
    if (action === 'discard') {
      this.db.prepare("UPDATE policy_changes SET state = 'discarded', decided_at = ? WHERE change_id = ?").run(at, changeId)
      this.ledger.append({ kind: 'policy.change-discarded', actor, subject: changeId })
      return { changeId, text: 'Discarded; the settings are unchanged.' }
    }
    let state: 'applied' | 'failed' = 'applied'
    let text: string
    let revision: number | null = null
    try {
      const merged = PolicySchema.parse(deepMerge(this.store.current().policy, JSON.parse(String(row.patch))))
      revision = this.store.propose(merged, 'owner-button', `chat: ${String(row.summary)}`.slice(0, 300))
      text = `Applied: settings are now at revision ${revision}.`
    } catch (error) {
      state = 'failed'
      text = `Not applied: ${String(error).slice(0, 300)}`
    }
    transaction(this.db, () => {
      this.db.prepare('UPDATE policy_changes SET state = ?, revision = ?, result = ?, decided_at = ? WHERE change_id = ?').run(state, revision, text, at, changeId)
      this.ledger.append({ kind: `policy.change-${state}`, actor, subject: changeId, data: { revision } })
    })
    return { changeId, text }
  }
}

/** Every leaf that differs, as a dotted path (arrays compare whole). */
export function changes(before: unknown, after: unknown, path = ''): Array<{ path: string, from: unknown, to: unknown }> {
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (isObject(before) && isObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(k => changes(before[k], after[k], path === '' ? k : `${path}.${k}`))
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, from: before, to: after }]
}

/** A Policy value at a dotted path, or undefined. */
export function at(policy: Policy, path: string): unknown {
  return path.split('.').filter(Boolean).reduce<unknown>((v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), policy)
}

function show(value: unknown): string {
  return value === undefined ? '(unset)' : JSON.stringify(value)
}

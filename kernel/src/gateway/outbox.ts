import type { DatabaseSync } from 'node:sqlite'
import { type Attachment, type GatewayPolicy, type OutboundMessage, type OutboxDraft, OutboxDraftSchema } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'

/**
 * The outbox: every outbound message is stored before it is sent. Code, not prompts,
 * enforces the purpose, the word cap, one item per idempotency key, and no localhost links.
 */

export class OutboxRefused extends Error {
  readonly code: 'duplicate' | 'word-cap' | 'localhost-link' | 'unknown-thread'

  constructor(code: OutboxRefused['code'], message: string) {
    super(message)
    this.code = code
  }
}

export interface DueItem {
  readonly itemId: string
  readonly platform: string
  readonly message: OutboundMessage
}

const RECOVERED_PREFIX = '♻️ Recovered message, may be a duplicate:\n'
const LOCALHOST_LINK = /\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?\b/i
const LOCAL_ADDRESS = /(?:https?:\/\/)?(?:\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0)\b|\[::1\])(?::(\d+))?(?:\/[^\s)\]"'>,;]*)?/gi

/**
 * Daemon's own words about work may quote a local address (a dev server the worker tested); a person
 * elsewhere cannot open it, so it is named instead. One word for one, so a word cap still holds.
 */
export function withoutLocalLinks(text: string): string {
  return text.replace(LOCAL_ADDRESS, (_address, port?: string) => (port ? `local-port-${port}` : 'the-work-machine'))
}

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length
}

export class Outbox {
  private readonly db: DatabaseSync
  private readonly now: () => Date
  /** Quiet hours: `next` items to a Thread for which this is true wait. */
  private readonly isQuiet: (threadId: string) => boolean

  constructor(db: DatabaseSync, now: () => Date = () => new Date(), isQuiet: (threadId: string) => boolean = () => false) {
    this.db = db
    this.now = now
    this.isQuiet = isQuiet
  }

  /**
   * The only way a message leaves daemon. Throws `OutboxRefused` instead of storing a bad item.
   * `attachments` is a kernel-only argument: host RPC drafts cannot carry files.
   */
  enqueue(input: OutboxDraft, policy: GatewayPolicy, paused: boolean, attachments: readonly Attachment[] = []): { itemId: string } {
    const draft = OutboxDraftSchema.parse(input)
    const cap = draft.purpose === 'ack' && draft.forWorkTicket ? policy.wordCaps.ackWork : policy.wordCaps[draft.purpose]
    const words = wordCount(draft.text)
    if (words > cap) throw new OutboxRefused('word-cap', `${draft.purpose} has ${words} words; the cap is ${cap}`)
    if (LOCALHOST_LINK.test(draft.text)) throw new OutboxRefused('localhost-link', 'localhost links cannot be opened by a person on another device; attach a file instead')
    if (!this.db.prepare('SELECT 1 FROM threads WHERE thread_id = ?').get(draft.threadId)) {
      throw new OutboxRefused('unknown-thread', `no thread ${draft.threadId}`)
    }
    if (this.db.prepare('SELECT 1 FROM outbox_items WHERE idempotency_key = ?').get(draft.idempotencyKey)) {
      throw new OutboxRefused('duplicate', `already sent or queued: ${draft.idempotencyKey}`)
    }
    const now = this.now().toISOString()
    const itemId = uuidv7()
    this.db.prepare(`
      INSERT INTO outbox_items (item_id, thread_id, purpose, severity, text, buttons, reply_to_envelope_id, ticket_id,
        idempotency_key, state, next_attempt_at, created_at, updated_at, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(itemId, draft.threadId, draft.purpose, draft.severity, draft.text, draft.buttons ? JSON.stringify(draft.buttons) : null,
      draft.replyToEnvelopeId ?? null, draft.ticketId ?? null, draft.idempotencyKey,
      paused && draft.severity !== 'interrupt' ? 'held' : 'queued', now, now, now, attachments.length > 0 ? JSON.stringify(attachments) : null)
    return { itemId }
  }

  /**
   * After a crash: an item caught mid-send is re-queued once, labelled as a possible
   * duplicate, unless it is older than the recovery window or already retried enough.
   */
  recoverAfterCrash(policy: GatewayPolicy['outbox']): { requeued: number, failed: number } {
    return transaction(this.db, () => {
      const cutoff = new Date(this.now().getTime() - policy.recoveryMaxAgeHours * 3_600_000).toISOString()
      const now = this.now().toISOString()
      const failed = this.db.prepare(`
        UPDATE outbox_items SET state = 'failed', last_error = 'crashed mid-send; too old or retried too often', updated_at = ?
        WHERE state = 'sending' AND (created_at < ? OR attempts >= 3)
      `).run(now, cutoff).changes
      const requeued = this.db.prepare(`
        UPDATE outbox_items SET state = 'queued', recovered = 1, next_attempt_at = ?, updated_at = ? WHERE state = 'sending'
      `).run(now, now).changes
      return { requeued: Number(requeued), failed: Number(failed) }
    })
  }

  /**
   * The head of each Thread's queue, if it is ready to go. FIFO per Thread: nothing is sent while an
   * earlier item on its Thread is unsent. Digest items wait for the digest.
   */
  due(): DueItem[] {
    const rows = this.db.prepare(`
      SELECT o.item_id, o.thread_id, o.reply_to_envelope_id, o.text, o.buttons, o.attachments, o.recovered, o.state, o.next_attempt_at, o.severity,
             t.platform, t.platform_chat_id, t.platform_thread_id, e.platform_message_id AS reply_to
      FROM outbox_items o
      JOIN threads t ON t.thread_id = o.thread_id
      LEFT JOIN envelopes e ON e.envelope_id = o.reply_to_envelope_id
      WHERE o.seq IN (SELECT MIN(seq) FROM outbox_items WHERE state NOT IN ('sent', 'failed') AND severity != 'digest' GROUP BY thread_id)
      ORDER BY o.seq
    `).all()
    const now = this.now().toISOString()
    return rows
      .filter(row => row.state === 'queued' && String(row.next_attempt_at) <= now)
      // A reply to a person's own message goes even in their quiet hours: they just wrote.
      .filter(row => row.severity !== 'next' || row.reply_to_envelope_id !== null || !this.isQuiet(String(row.thread_id)))
      .map(row => ({
        itemId: String(row.item_id),
        platform: String(row.platform),
        message: {
          itemId: String(row.item_id),
          platformChatId: String(row.platform_chat_id),
          platformThreadId: row.platform_thread_id === null ? null : String(row.platform_thread_id),
          text: (row.recovered === 1 ? RECOVERED_PREFIX : '') + String(row.text),
          buttons: row.buttons === null ? [] : JSON.parse(String(row.buttons)) as OutboundMessage['buttons'],
          replyToPlatformMessageId: row.reply_to === null ? null : String(row.reply_to),
          attachments: row.attachments === null ? [] : JSON.parse(String(row.attachments)) as Attachment[],
        },
      }))
  }

  markSending(itemId: string): void {
    this.setState(itemId, 'sending', 'queued')
  }

  markSent(itemId: string, platformMessageId: string): void {
    transaction(this.db, () => {
      this.setState(itemId, 'sent', 'sending')
      this.db.prepare('INSERT INTO delivery_receipts (item_id, platform_message_id, delivered_at) VALUES (?, ?, ?)')
        .run(itemId, platformMessageId, this.now().toISOString())
    })
  }

  /** Backoff 5 s doubling to 5 min; after `maxAttempts` the item fails. Returns the new state. */
  markAttemptFailed(itemId: string, error: string, policy: GatewayPolicy['outbox']): 'queued' | 'failed' {
    const row = this.db.prepare('SELECT attempts FROM outbox_items WHERE item_id = ?').get(itemId) as { attempts: number }
    const attempts = row.attempts + 1
    const state = attempts >= policy.maxAttempts ? 'failed' : 'queued'
    const delay = Math.min(policy.initialBackoffMs * 2 ** (attempts - 1), policy.maxBackoffMs)
    const now = this.now()
    this.db.prepare(`
      UPDATE outbox_items SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
      WHERE item_id = ? AND state = 'sending'
    `).run(state, attempts, new Date(now.getTime() + delay).toISOString(), error.slice(0, 500), now.toISOString(), itemId)
    return state
  }

  /** Kill switch: hold everything unsent except `interrupt` items; resume puts it back in order. */
  holdAll(): number {
    return Number(this.db.prepare("UPDATE outbox_items SET state = 'held', updated_at = ? WHERE state = 'queued' AND severity != 'interrupt'").run(this.now().toISOString()).changes)
  }

  resumeAll(): number {
    return Number(this.db.prepare("UPDATE outbox_items SET state = 'queued', updated_at = ? WHERE state = 'held'").run(this.now().toISOString()).changes)
  }

  state(itemId: string): string | undefined {
    const row = this.db.prepare('SELECT state FROM outbox_items WHERE item_id = ?').get(itemId)
    return row ? String(row.state) : undefined
  }

  private setState(itemId: string, to: string, from: string): void {
    const changed = this.db.prepare('UPDATE outbox_items SET state = ?, updated_at = ? WHERE item_id = ? AND state = ?')
      .run(to, this.now().toISOString(), itemId, from).changes
    if (changed !== 1) throw new Error(`outbox item ${itemId} is not ${from}`)
  }
}

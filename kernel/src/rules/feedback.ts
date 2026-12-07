import type { DatabaseSync } from 'node:sqlite'
import { uuidv7 } from '../ids.ts'

/**
 * The owner's feedback, bound by code to the work it is about, never by asking a
 * model. A bare `/wrong` is about the Desk burst it was sent in and, when the last result delivered
 * on that Thread is recent, about that result's Ticket too. A reaction is about the message it is on.
 */

/** `/wrong` on a Thread: a thumbs-down on the last result's Ticket if it is younger than `hours`. */
export function bindCorrection(db: DatabaseSync, now: Date, hours: number, threadId: string, burst: string): string | null {
  const since = new Date(now.getTime() - hours * 3_600_000).toISOString()
  const result = db.prepare(`
    SELECT item_id, ticket_id FROM outbox_items WHERE thread_id = ? AND purpose = 'result' AND ticket_id IS NOT NULL AND created_at >= ?
    ORDER BY created_at DESC LIMIT 1
  `).get(threadId, since)
  db.prepare("INSERT INTO feedback (feedback_id, value, source, outbox_item_id, ticket_id, burst, at) VALUES (?, 'down', 'command', ?, ?, ?, ?)")
    .run(uuidv7(now.getTime()), result?.item_id ?? null, result?.ticket_id ?? null, burst, now.toISOString())
  return result === undefined ? null : String(result.ticket_id)
}

/** The outbox item a platform message id belongs to, on that platform's Thread; null if it is not daemon's. */
export function itemOfMessage(db: DatabaseSync, threadId: string, platformMessageId: string): string | null {
  const row = db.prepare('SELECT o.item_id FROM delivery_receipts r JOIN outbox_items o ON o.item_id = r.item_id WHERE r.platform_message_id = ? AND o.thread_id = ?').get(platformMessageId, threadId)
  return row === undefined ? null : String(row.item_id)
}

/** A reaction on one of daemon's own messages: the Ticket it carried, or the Desk burst it answered. */
export function recordReaction(db: DatabaseSync, now: Date, itemId: string, value: 'up' | 'down'): { ticketId: string | null, burst: string | null } {
  const item = db.prepare('SELECT ticket_id, thread_id, created_at FROM outbox_items WHERE item_id = ?').get(itemId)
  if (item === undefined) return { ticketId: null, burst: null }
  const ticketId = item.ticket_id === null ? null : String(item.ticket_id)
  const desk = ticketId === null ? db.prepare('SELECT session_id FROM desk_bindings WHERE thread_id = ? ORDER BY last_message_at DESC LIMIT 1').get(String(item.thread_id)) : undefined
  const burst = desk === undefined ? null : String(desk.session_id)
  db.prepare("INSERT INTO feedback (feedback_id, value, source, outbox_item_id, ticket_id, burst, at) VALUES (?, ?, 'reaction', ?, ?, ?, ?)")
    .run(uuidv7(now.getTime()), value, itemId, ticketId, burst, now.toISOString())
  return { ticketId, burst }
}

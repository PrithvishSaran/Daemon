import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { LIVE_STAGES } from '@daemon/contract'
import type { Tickets } from '../tickets/tickets.ts'

/**
 * Per-leg bearers: minted by the kernel for one leg of one Ticket, they reach only that
 * Ticket's baton RPC and egress allowance, and stop working when revoked or when the Ticket is no
 * longer live. Only the hash is stored.
 */

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * The bearer a child presents: the token itself, or the placeholder JWT whose signature segment
 * is the token (the model broker and the baton RPC share one per-leg secret).
 */
export function tokenOf(presented: string): string {
  const parts = presented.split('.')
  return parts.length === 3 ? parts[2]! : presented
}

export class Bearers {
  private readonly db: DatabaseSync
  private readonly tickets: Tickets
  private readonly now: () => Date

  constructor(db: DatabaseSync, tickets: Tickets, now: () => Date) {
    this.db = db
    this.tickets = tickets
    this.now = now
  }

  /** A worker's bearer, or a checker's: the checker's reaches only its verdict. */
  mint(ticketId: string, leg: number, role: 'worker' | 'checker' = 'worker'): string {
    this.tickets.view(ticketId)
    const token = randomBytes(32).toString('base64url')
    this.db.prepare('INSERT INTO leg_bearers (token_hash, ticket_id, leg, created_at, role) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), ticketId, leg, this.now().toISOString(), role)
    return token
  }

  /** The Ticket, leg and role a presented bearer belongs to, or null if unknown, revoked, or the Ticket ended. */
  resolve(presented: string): { ticketId: string, leg: number, role: 'worker' | 'checker' } | null {
    const row = this.db.prepare('SELECT ticket_id, leg, role FROM leg_bearers WHERE token_hash = ? AND revoked_at IS NULL').get(hashToken(tokenOf(presented)))
    if (!row) return null
    const ticketId = String(row.ticket_id)
    if (!LIVE_STAGES.has(this.tickets.stage(ticketId).stage)) return null
    return { ticketId, leg: Number(row.leg), role: String(row.role) as 'worker' | 'checker' }
  }

  revoke(ticketId: string, leg?: number): number {
    return Number(this.db.prepare('UPDATE leg_bearers SET revoked_at = ? WHERE ticket_id = ? AND (? IS NULL OR leg = ?) AND revoked_at IS NULL')
      .run(this.now().toISOString(), ticketId, leg ?? null, leg ?? null).changes)
  }
}

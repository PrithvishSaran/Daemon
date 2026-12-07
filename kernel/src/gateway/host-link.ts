import type { DatabaseSync } from 'node:sqlite'
import type { HostTrigger } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'

/**
 * The kernel's side of the host link. Explicit Triggers wait here until the host
 * claims them; a claim is a lease, so a Trigger the host took but never handed to a Desk (because it
 * crashed) is offered again. The host's heartbeat tells the kernel when to send the restart ack.
 */
export class HostLink {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db
    this.now = now
  }

  heartbeat(): void {
    this.db.prepare("INSERT INTO kernel_state (key, value) VALUES ('host_seen_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(this.now().toISOString())
  }

  hostUp(silentAfterSeconds: number): boolean {
    const row = this.db.prepare("SELECT value FROM kernel_state WHERE key = 'host_seen_at'").get()
    return row !== undefined && this.now().getTime() - Date.parse(String(row.value)) < silentAfterSeconds * 1000
  }

  /** Up to `max` explicit Triggers not delivered and not under a live lease, oldest first. */
  claim(max: number, leaseSeconds: number): HostTrigger[] {
    return transaction(this.db, () => {
      const now = this.now()
      const leaseCutoff = new Date(now.getTime() - leaseSeconds * 1000).toISOString()
      const rows = this.db.prepare(`
        SELECT t.trigger_id, t.envelope_id, t.thread_id, t.account_id, t.sender_class, t.created_at,
               th.platform, th.kind, a.person_id, e.text, e.quoted, e.command_name, e.command_args, e.files
        FROM triggers t
        JOIN envelopes e ON e.envelope_id = t.envelope_id
        JOIN threads th ON th.thread_id = t.thread_id
        JOIN accounts a ON a.account_id = t.account_id
        WHERE t.gate_result = 'explicit' AND t.delivered_at IS NULL AND (t.claimed_at IS NULL OR t.claimed_at < ?)
        ORDER BY t.created_at, t.trigger_id LIMIT ?
      `).all(leaseCutoff, max)
      const mark = this.db.prepare('UPDATE triggers SET claimed_at = ? WHERE trigger_id = ?')
      for (const row of rows) mark.run(now.toISOString(), String(row.trigger_id))
      return rows.map(row => ({
        triggerId: String(row.trigger_id),
        envelopeId: String(row.envelope_id),
        threadId: String(row.thread_id),
        platform: String(row.platform),
        conversationKind: row.kind as HostTrigger['conversationKind'],
        accountId: String(row.account_id),
        personId: row.person_id === null ? null : String(row.person_id),
        senderClass: row.sender_class as HostTrigger['senderClass'],
        receivedAt: String(row.created_at),
        text: String(row.text),
        quoted: JSON.parse(String(row.quoted)) as HostTrigger['quoted'],
        command: row.command_name === null ? null : { name: String(row.command_name), args: String(row.command_args ?? '') },
        files: row.files === null ? [] : JSON.parse(String(row.files)) as HostTrigger['files'],
      }))
    })
  }

  delivered(triggerId: string): void {
    const changed = this.db.prepare("UPDATE triggers SET delivered_at = ? WHERE trigger_id = ? AND gate_result = 'explicit'")
      .run(this.now().toISOString(), triggerId).changes
    if (changed !== 1) throw new Error(`no explicit trigger ${triggerId}`)
  }

  envelopeOf(triggerId: string): string {
    const row = this.db.prepare('SELECT envelope_id FROM triggers WHERE trigger_id = ?').get(triggerId)
    if (!row) throw new Error(`no trigger ${triggerId}`)
    return String(row.envelope_id)
  }

  /** A Trigger the kernel settled itself (a kernel command, a button, an answer): never offered to the host. */
  consume(triggerId: string): void {
    const now = this.now().toISOString()
    this.db.prepare('UPDATE triggers SET claimed_at = ?, delivered_at = ? WHERE trigger_id = ?').run(now, now, triggerId)
  }

  /** Explicit Triggers nobody has claimed for `afterSeconds`: who gets the restart ack. */
  waitingUnclaimed(afterSeconds: number): Array<{ triggerId: string, threadId: string, envelopeId: string }> {
    const cutoff = new Date(this.now().getTime() - afterSeconds * 1000).toISOString()
    return this.db.prepare(`
      SELECT trigger_id, thread_id, envelope_id FROM triggers
      WHERE gate_result = 'explicit' AND delivered_at IS NULL AND claimed_at IS NULL AND created_at < ?
    `).all(cutoff).map(row => ({ triggerId: String(row.trigger_id), threadId: String(row.thread_id), envelopeId: String(row.envelope_id) }))
  }
}

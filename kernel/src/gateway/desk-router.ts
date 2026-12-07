import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DeskRoute, GatewayPolicy } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'

/**
 * Decides which dsh session an explicit message goes to. Model-free and durable:
 * a session is reused while the burst is alive (last message newer than `idleMinutes`, fewer than
 * `maxMessages`), otherwise the next message starts a fresh session. Each Trigger remembers its
 * route, so a Trigger offered again after a host crash lands in the same session.
 */
export class DeskRouter {
  private readonly db: DatabaseSync
  private readonly now: () => Date

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db
    this.now = now
  }

  route(triggerId: string, settings: GatewayPolicy['desk']): DeskRoute {
    return transaction(this.db, () => {
      const t = this.trigger(triggerId)
      const deskKey = deskKeyOf(t)
      if (t.desk_session_id !== null) {
        const bound = this.binding(deskKey)
        return { deskKey, sessionId: String(t.desk_session_id), rotation: Number(bound?.rotation ?? 1), fresh: t.desk_fresh === 1 }
      }
      const now = this.now()
      const binding = this.binding(deskKey)
      const idle = binding !== undefined && now.getTime() - Date.parse(String(binding.last_message_at)) > settings.idleMinutes * 60_000
      const full = binding !== undefined && Number(binding.message_count) >= settings.maxMessages
      const fresh = binding === undefined || binding.rotate_next === 1 || (settings.mode === 'burst' && (idle || full))

      let route: DeskRoute
      if (fresh) {
        const rotation = Number(binding?.rotation ?? 0) + 1
        route = { deskKey, sessionId: sessionIdFor(deskKey, rotation), rotation, fresh: true }
        this.db.prepare(`
          INSERT INTO desk_bindings (desk_key, thread_id, person_id, session_id, rotation, started_at, last_message_at, message_count, rotate_next)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)
          ON CONFLICT (desk_key) DO UPDATE SET session_id = excluded.session_id, rotation = excluded.rotation,
            started_at = excluded.started_at, last_message_at = excluded.last_message_at, message_count = 1, rotate_next = 0
        `).run(deskKey, String(t.thread_id), t.person_id === null ? null : String(t.person_id), route.sessionId, rotation, now.toISOString(), now.toISOString())
      } else {
        route = { deskKey, sessionId: String(binding.session_id), rotation: Number(binding.rotation), fresh: false }
        this.db.prepare('UPDATE desk_bindings SET last_message_at = ?, message_count = message_count + 1 WHERE desk_key = ?')
          .run(now.toISOString(), deskKey)
      }
      this.db.prepare('UPDATE triggers SET desk_session_id = ?, desk_fresh = ? WHERE trigger_id = ?')
        .run(route.sessionId, route.fresh ? 1 : 0, triggerId)
      return route
    })
  }

  /** `/new`: the Desk the Trigger's sender talks to starts fresh with the next message. */
  requestRotation(triggerId: string): void {
    const deskKey = deskKeyOf(this.trigger(triggerId))
    this.db.prepare('UPDATE desk_bindings SET rotate_next = 1 WHERE desk_key = ?').run(deskKey)
  }

  private trigger(triggerId: string) {
    const row = this.db.prepare(`
      SELECT t.thread_id, t.account_id, t.gate_result, t.desk_session_id, t.desk_fresh, th.kind, a.person_id
      FROM triggers t JOIN threads th ON th.thread_id = t.thread_id JOIN accounts a ON a.account_id = t.account_id
      WHERE t.trigger_id = ?
    `).get(triggerId)
    if (!row) throw new Error(`no trigger ${triggerId}`)
    if (row.gate_result !== 'explicit') throw new Error(`trigger ${triggerId} is not explicit`)
    return row
  }

  private binding(deskKey: string) {
    return this.db.prepare('SELECT session_id, rotation, last_message_at, message_count, rotate_next FROM desk_bindings WHERE desk_key = ?').get(deskKey)
  }
}

/** A DM has one Desk; in a shared channel each Person gets their own. */
function deskKeyOf(t: Record<string, unknown>): string {
  return t.kind === 'dm' ? String(t.thread_id) : `${String(t.thread_id)}~${String(t.person_id ?? t.account_id)}`
}

/**
 * `desk-<readable part>-<hash>-<rotation>`: safe as a file name on Windows (Thread ids contain `:`),
 * unique per Desk key, and readable in the Web UI's session list.
 */
export function sessionIdFor(deskKey: string, rotation: number): string {
  const readable = deskKey.replace(/[^A-Za-z0-9-]+/g, '_').slice(0, 40)
  const hash = createHash('sha256').update(deskKey).digest('hex').slice(0, 8)
  return `desk-${readable}-${hash}-${rotation}`
}

import type { DatabaseSync } from 'node:sqlite'

/**
 * Quiet hours per Person (`/quiet 22:00-07:00`): `next` messages to that
 * Person's direct Thread wait until the quiet window ends; `interrupt` messages still go. Local time,
 * because the window is the owner's night.
 */

const WINDOW = /^([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-3]):([0-5]\d)$/

export function parseQuietWindow(text: string): { from: string, to: string } | null {
  const m = WINDOW.exec(text.trim())
  if (!m || `${m[1]}:${m[2]}` === `${m[3]}:${m[4]}`) return null
  return { from: `${m[1]}:${m[2]}`, to: `${m[3]}:${m[4]}` }
}

/** Whether `at` falls in [from, to), wrapping past midnight when `to` < `from`. */
export function inWindow(at: Date, from: string, to: string): boolean {
  const minutes = at.getHours() * 60 + at.getMinutes()
  const f = toMinutes(from)
  const t = toMinutes(to)
  return f < t ? minutes >= f && minutes < t : minutes >= f || minutes < t
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h! * 60 + m!
}

/** A predicate for the outbox: is this Thread a direct chat whose Person is in quiet hours now? */
export function quietHours(db: DatabaseSync, now: () => Date): (threadId: string) => boolean {
  return (threadId) => {
    const row = db.prepare(`
      SELECT s.quiet_from, s.quiet_to FROM threads t
      JOIN thread_participants tp ON tp.thread_id = t.thread_id
      JOIN accounts a ON a.account_id = tp.account_id
      JOIN person_settings s ON s.person_id = a.person_id
      WHERE t.thread_id = ? AND t.kind = 'dm' AND s.quiet_from IS NOT NULL LIMIT 1
    `).get(threadId)
    return row !== undefined && inWindow(now(), String(row.quiet_from), String(row.quiet_to))
  }
}

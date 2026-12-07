import type { DatabaseSync } from 'node:sqlite'
import type { ConsoleBoard, PanelState } from '@daemon/contract'
import type { Timing } from '../routines/timing.ts'
import type { Tickets } from '../tickets/tickets.ts'

/**
 * The daemon app's Inbox, Automations and Activity, read in one call.
 *
 * Inbox: every message to the owner that still carries buttons nobody pressed (a press arrives as a
 * `button` command whose argument is the button id), minus questions no longer open; plus the
 * panel's needs and health problems. Automations: routines, watches (built-in self-watches
 * included), recent incidents and house rules. Activity: recent Tickets, model use per day and the
 * scorecard.
 */

const CARD_DAYS = 14
const INCIDENT_DAYS = 14
const USAGE_DAYS = 14
const TICKETS_SHOWN = 40

export interface BoardDeps {
  readonly db: DatabaseSync
  readonly tickets: Tickets
  readonly panel: () => PanelState
  readonly routineProblems: () => ReadonlyArray<{ id: string, message: string }>
  readonly scorecard: () => string
  readonly now: () => Date
}

export function consoleBoard(deps: BoardDeps): ConsoleBoard {
  const { db, now } = deps
  const at = now()
  const since = (days: number) => new Date(at.getTime() - days * 86_400_000).toISOString()
  const panel = deps.panel()

  const pressed = new Set(db.prepare("SELECT command_args FROM envelopes WHERE command_name = 'button' AND received_at >= ?").all(since(CARD_DAYS + 1)).map(r => String(r.command_args)))
  const cards = db.prepare(`
    SELECT o.item_id, o.thread_id, o.purpose, o.text, o.buttons, o.created_at FROM outbox_items o
    WHERE o.buttons IS NOT NULL AND o.buttons != '[]' AND o.created_at >= ? AND o.state != 'failed'
      AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.outbox_item_id = o.item_id AND q.state != 'open')
      AND EXISTS (SELECT 1 FROM thread_participants tp JOIN accounts a ON a.account_id = tp.account_id JOIN persons p ON p.person_id = a.person_id
                  WHERE tp.thread_id = o.thread_id AND p.class = 'owner')
    ORDER BY o.seq DESC
  `).all(since(CARD_DAYS)).flatMap((r) => {
    const buttons = JSON.parse(String(r.buttons)) as Array<{ id: string, label: string }>
    if (buttons.some(b => pressed.has(b.id))) return []
    return [{ itemId: String(r.item_id), threadId: String(r.thread_id), purpose: String(r.purpose), text: String(r.text), buttons, at: String(r.created_at) }]
  })

  const lastOccurrence = db.prepare('SELECT occurrence_at, status, ticket_id FROM routine_occurrences WHERE routine_id = ? ORDER BY occurrence_at DESC LIMIT 1')
  const routines = db.prepare('SELECT routine_id, spec, enabled, switched_off FROM routines ORDER BY routine_id').all().map((r) => {
    const spec = JSON.parse(String(r.spec)) as { title?: string, timing: Timing }
    const last = lastOccurrence.get(String(r.routine_id))
    return {
      id: String(r.routine_id),
      title: spec.title ?? String(r.routine_id),
      state: Number(r.enabled) === 0 ? 'not loaded' as const : Number(r.switched_off) === 1 ? 'off' as const : 'on' as const,
      timing: timingText(spec.timing),
      last: last ? { at: String(last.occurrence_at), status: String(last.status), ticketId: last.ticket_id === null ? null : String(last.ticket_id) } : null,
    }
  })

  const lastRun = db.prepare('SELECT MAX(at) AS at FROM watch_runs WHERE watch_id = ?')
  const watches = db.prepare('SELECT watch_id, spec, enabled, switched_off, state, last_value FROM watches WHERE enabled = 1 ORDER BY watch_id').all().map((r) => {
    const spec = JSON.parse(String(r.spec)) as { title?: string, self?: string, timing: Timing }
    let detail: string | null = null
    if (r.last_value !== null) {
      const value = JSON.parse(String(r.last_value)) as { detail?: unknown }
      detail = typeof value.detail === 'string' ? value.detail : JSON.stringify(value).slice(0, 200)
    }
    const ran = lastRun.get(String(r.watch_id))?.at
    return {
      id: String(r.watch_id),
      title: spec.title ?? String(r.watch_id),
      state: String(r.state),
      on: Number(r.switched_off) === 0,
      builtIn: spec.self !== undefined,
      timing: timingText(spec.timing),
      detail,
      lastRunAt: ran === null || ran === undefined ? null : String(ran),
    }
  })

  const incidents = db.prepare(`
    SELECT incident_id, watch_id, opened_at, closed_at, ticket_id FROM incidents WHERE closed_at IS NULL OR opened_at >= ? ORDER BY opened_at DESC LIMIT 50
  `).all(since(INCIDENT_DAYS)).map(r => ({
    id: String(r.incident_id), watchId: String(r.watch_id), openedAt: String(r.opened_at),
    closedAt: r.closed_at === null ? null : String(r.closed_at), ticketId: r.ticket_id === null ? null : String(r.ticket_id),
  }))

  const houseRules = db.prepare('SELECT rule_id, name, text, status, updated_at FROM house_rules ORDER BY updated_at DESC LIMIT 50').all().map(r => ({
    id: String(r.rule_id), name: String(r.name), text: String(r.text), status: String(r.status), updatedAt: String(r.updated_at),
  }))

  const tickets = deps.tickets.list({ limit: TICKETS_SHOWN }).map(t => ({
    ticketId: t.ticketId, title: t.title, class: t.class, stage: t.stage, reason: t.reason,
    requester: t.requester.kind === 'person' ? 'person' : `${t.requester.kind} ${t.requester.id}`,
    legs: t.legs, createdAt: t.createdAt,
    lastReport: t.lastReport ? { status: t.lastReport.status, summary: t.lastReport.summary, at: t.lastReport.at } : null,
  }))

  const days = new Map<string, { day: string, pct: number, requests: number, byRole: Record<string, number> }>()
  for (const r of db.prepare(`
    SELECT day, role, SUM(weekly_pct) AS pct, COUNT(*) AS n FROM spend WHERE day >= ? GROUP BY day, role ORDER BY day DESC
  `).all(since(USAGE_DAYS).slice(0, 10))) {
    const day = String(r.day)
    const entry = days.get(day) ?? { day, pct: 0, requests: 0, byRole: {} }
    const pct = Number(r.pct ?? 0)
    entry.pct += pct
    entry.requests += Number(r.n)
    entry.byRole[String(r.role)] = (entry.byRole[String(r.role)] ?? 0) + pct
    days.set(day, entry)
  }

  return {
    at: at.toISOString(),
    inbox: { cards, needs: panel.needs, health: panel.health, paused: panel.paused },
    automations: { routines, brokenRoutines: [...deps.routineProblems()], watches, incidents, houseRules },
    activity: { header: panel.header, tickets, usage: [...days.values()], scorecard: deps.scorecard() },
  }
}

/** A schedule in words: "daily 08:30", "every 15 min", "mon, wed at 09:00", "once at …". */
export function timingText(timing: Timing): string {
  const zone = 'time_zone' in timing && timing.time_zone ? ` (${timing.time_zone})` : ''
  switch (timing.kind) {
    case 'daily': return `daily ${timing.at}${zone}`
    case 'weekly': return `${timing.days.join(', ')} at ${timing.at}${zone}`
    case 'every': return timing.minutes % 60 === 0 ? `every ${timing.minutes / 60} h` : `every ${timing.minutes} min`
    case 'at': return `once at ${timing.at}`
    case 'cron': return `cron ${timing.cron.expression}${timing.cron.time_zone ? ` (${timing.cron.time_zone})` : ''}`
    case 'on-watch': return 'when a watch fires'
  }
}

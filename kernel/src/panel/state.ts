import type { DatabaseSync } from 'node:sqlite'
import type { PanelState } from '@daemon/contract'
import { type BudgetMeter, formatPct } from '../budget/meter.ts'
import type { PolicyStore } from '../policy/store.ts'
import type { Tickets } from '../tickets/tickets.ts'

/**
 * The panel's state, computed where the data lives. "Does anything need me?" lists open
 * questions to the owner, parked Tickets, Tickets failed in the last week and pending pairings;
 * "is the system healthy?" lists only problems; the header holds the four numbers.
 */

const FAILED_SHOWN_DAYS = 7
const BUDGET_WARN_SHARE = 0.8

export interface PanelDeps {
  readonly db: DatabaseSync
  readonly policy: PolicyStore
  readonly tickets: Tickets
  readonly budget: BudgetMeter
  readonly paused: () => boolean
  readonly clockLive: () => boolean
  readonly adapters: () => ReadonlyArray<{ platform: string, state: string }>
  readonly routineProblems: () => ReadonlyArray<{ id: string, message: string }>
  /** Machines that are away with work waiting: "laptop offline since 23:10" and how many Tickets. */
  readonly machinesAway?: () => ReadonlyArray<{ away: string, tickets: number }>
  /** While a moved brain waits paused: the import report, and why resuming must wait. */
  readonly importNote?: () => string | null
  /** Watch files that do not compile. */
  readonly watchProblems?: () => ReadonlyArray<{ id: string, message: string }>
  /** Memory Level 1 is on but paused after repeated bad batches. */
  readonly memoryPaused: () => boolean
  /** The learner's drift alarms from the last Consolidate. */
  readonly driftAlarms: () => readonly string[]
  /** The would-accept review: each rule's week and recent would-accepts. */
  readonly review: () => PanelState['review']
  readonly now: () => Date
}

/** Open incidents as Inbox needs, each with why its watch last failed in place of the watch's id. */
export function incidentNeeds(db: DatabaseSync): PanelState['needs'] {
  const failing = db.prepare("SELECT data FROM ledger WHERE kind = 'watch.failing' AND subject = ? ORDER BY seq DESC LIMIT 1")
  return db.prepare('SELECT i.incident_id, i.watch_id, i.opened_at, w.spec FROM incidents i JOIN watches w ON w.watch_id = i.watch_id WHERE i.closed_at IS NULL ORDER BY i.opened_at').all().map(i => {
    const spec = JSON.parse(String(i.spec)) as { title?: string }
    const row = failing.get(String(i.watch_id))
    const why = row?.data ? (JSON.parse(String(row.data)) as { detail?: unknown }).detail : undefined
    return { kind: 'incident', ref: String(i.watch_id), title: `${spec.title ?? String(i.watch_id)} is failing`, detail: typeof why === 'string' && why !== '' ? why : `watch ${String(i.watch_id)}`, since: String(i.opened_at) }
  })
}

export function panelState(deps: PanelDeps): PanelState {
  const { db, policy: store, now } = deps
  const at = now()
  const policy = store.current().policy
  const live = deps.tickets.list({ live: true, limit: 500 })
  const dayStart = new Date(at.getFullYear(), at.getMonth(), at.getDate()).toISOString()

  const delivered = db.prepare(`
    SELECT o.purpose, o.reply_to_envelope_id FROM delivery_receipts r JOIN outbox_items o ON o.item_id = r.item_id WHERE r.delivered_at >= ?
  `).all(dayStart)
  const byPurpose: Record<string, number> = {}
  for (const row of delivered) byPurpose[String(row.purpose)] = (byPurpose[String(row.purpose)] ?? 0) + 1
  const spend = deps.budget.daySpent()
  const count = (sql: string, ...params: string[]) => Number(db.prepare(sql).get(...params)!.n)

  const needs: PanelState['needs'] = []
  for (const q of db.prepare(`
    SELECT q.question_id, q.kind, q.text, q.asked_at, q.expires_at FROM questions q JOIN persons p ON p.person_id = q.answerer_person_id
    WHERE q.state = 'open' AND p.class = 'owner' ORDER BY q.asked_at
  `).all()) {
    needs.push({ kind: q.kind === 'approval' ? 'approval' : 'question', ref: String(q.question_id), title: String(q.text).slice(0, 120), detail: `expires ${String(q.expires_at)}`, since: String(q.asked_at) })
  }
  // Waiting for a sleeping machine is not the owner's to act on: it shows under health.
  for (const t of live.filter(v => v.stage === 'parked' && v.reason !== 'site-offline')) {
    needs.push({ kind: 'parked', ref: t.ticketId, title: t.title, detail: `parked: ${t.reason ?? 'no reason given'}`, since: t.lastReport?.at ?? t.createdAt })
  }
  // Open incidents: a watch that is failing now.
  needs.push(...incidentNeeds(db))
  const failedSince = new Date(at.getTime() - FAILED_SHOWN_DAYS * 86_400_000).toISOString()
  for (const t of deps.tickets.list({ limit: 200 }).filter(v => v.stage === 'failed' && (v.lastReport?.at ?? v.createdAt) >= failedSince)) {
    needs.push({ kind: 'failed', ref: t.ticketId, title: t.title, detail: `failed: ${t.reason ?? 'unknown'}`, since: t.lastReport?.at ?? t.createdAt })
  }
  for (const p of db.prepare(`
    SELECT c.code, c.account_id, c.issued_at, a.platform, COALESCE(a.display_name, a.platform_user_id) AS name FROM pairing_codes c
    JOIN accounts a ON a.account_id = c.account_id WHERE c.used_at IS NULL AND c.expires_at > ? ORDER BY c.issued_at
  `).all(at.toISOString())) {
    needs.push({ kind: 'pairing', ref: String(p.account_id), title: `${String(p.name)} on ${String(p.platform)} asked to pair`, detail: `send /pair ${String(p.code)} as <name> to accept`, since: String(p.issued_at) })
  }

  const health: PanelState['health'] = []
  if (deps.paused()) health.push({ kind: 'paused', text: 'Paused: nothing runs and messages are held until you resume.' })
  if (!deps.clockLive()) health.push({ kind: 'clock', text: 'The kernel clock is not ticking: routines, digests and timeouts are stalled.' })
  for (const a of deps.adapters().filter(a => a.state !== 'running')) health.push({ kind: 'adapter', text: `${a.platform} is ${a.state}.` })
  const failed = db.prepare(`
    SELECT COUNT(*) AS n, MAX(last_error) AS error FROM outbox_items WHERE state = 'failed' AND updated_at >= ?
  `).get(new Date(at.getTime() - 86_400_000).toISOString())!
  if (Number(failed.n) > 0) health.push({ kind: 'outbox', text: `${Number(failed.n)} message(s) failed to send in the last 24 h${failed.error ? ` (${String(failed.error).slice(0, 120)})` : ''}.` })
  const cap = policy.caps.dailyGlobalPct
  if (cap !== null && spend.pct >= cap * BUDGET_WARN_SHARE) health.push({ kind: 'budget', text: `Spend today is ${formatPct(spend.pct)} of the ${cap} weekly-% daily cap.` })
  for (const w of deps.watchProblems?.() ?? []) health.push({ kind: 'watch', text: `The watch file ${w.id}.md is not loaded: ${w.message.slice(0, 200)}` })
  for (const r of deps.routineProblems()) health.push({ kind: 'routine', text: `The routine file ${r.id}.md is not loaded: ${r.message.slice(0, 200)}` })
  for (const text of deps.driftAlarms()) health.push({ kind: 'learner', text })
  const note = deps.importNote?.() ?? null
  if (note !== null) health.push({ kind: 'machine', text: note })
  for (const m of deps.machinesAway?.() ?? []) health.push({ kind: 'machine', text: `Waiting for ${m.away}: ${m.tickets} Ticket${m.tickets === 1 ? '' : 's'}.` })
  if (deps.memoryPaused()) health.push({ kind: 'memory', text: 'Memory Level 1 is paused: the model kept proposing facts that failed the checks. Memory works at Level 0; send /memory on to retry.' })

  return {
    at: at.toISOString(),
    header: {
      attention: {
        total: delivered.length,
        unprompted: delivered.filter(r => r.reply_to_envelope_id === null).length,
        target: policy.gateway.attention.ownerDailyTarget,
        byPurpose,
      },
      spend: { pct: spend.pct, capPct: cap },
      running: live.filter(v => v.stage === 'running').length,
      held: {
        held: count("SELECT COUNT(*) AS n FROM outbox_items WHERE state = 'held'"),
        digest: count("SELECT COUNT(*) AS n FROM outbox_items WHERE severity = 'digest' AND folded_into IS NULL AND state IN ('queued', 'held')"),
      },
    },
    paused: deps.paused(),
    needs: needs.sort((a, b) => a.since.localeCompare(b.since)),
    health,
    review: deps.review(),
  }
}

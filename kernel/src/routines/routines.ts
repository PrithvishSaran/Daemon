import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../db/open-writer.ts'
import { OutboxRefused } from '../gateway/outbox.ts'
import type { Outbox } from '../gateway/outbox.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { TicketRefused, type Tickets } from '../tickets/tickets.ts'
import { type CompiledRoutine, type RoutineSpec, compileRoutine } from './compile.ts'
import { occurrencesBetween, timingZone } from './timing.ts'

/**
 * Routines on the kernel clock. The kernel compiles `routines/*.md`, and each
 * occurrence creates a Ticket directly, with a standing-order Mandate (Policy revision + routine
 * revision), exactly once per occurrence id. When several occurrences fell due while the machine
 * slept, the newest runs and the older ones are named in one catch-up line: never silence, never a
 * duplicate run. Nothing runs while the kill switch is on; those occurrences count as missed.
 */

const SYNC_EVERY_MS = 5000
/** A week of the shortest `every` (5 min) is two batches. */
const MAX_OCCURRENCES_PER_BATCH = 1000
const CATCH_UP_LISTED = 5

interface RoutineRow {
  readonly routineId: string
  readonly revision: number
  readonly spec: RoutineSpec & { readonly instructions: string }
  readonly checkedThrough: Date
  readonly compiledAt: Date
}

export class Routines {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly tickets: Tickets
  private readonly outbox: Outbox
  private readonly dir: string
  private readonly paused: () => boolean
  private readonly alert: (key: string, text: string) => void
  private readonly ownerThread: () => string | null
  private readonly attached: (ticketId: string) => void
  private lastSync = 0
  /** Routine files that failed to compile at the last sync, with the reason (for the panel). */
  private readonly broken = new Map<string, string>()
  /** Per routine: scanned to here with nothing due (saves rescanning; not persisted). */
  private readonly scanned = new Map<string, number>()

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, tickets: Tickets, outbox: Outbox, dir: string
    paused: () => boolean, alert: (key: string, text: string) => void, ownerThread: () => string | null
    /** A routine Ticket with a folder: places it on the machine that holds the folder (default: nothing). */
    attached?: (ticketId: string) => void
  }) {
    this.attached = deps.attached ?? (() => {})
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.tickets = deps.tickets
    this.outbox = deps.outbox
    this.dir = deps.dir
    this.paused = deps.paused
    this.alert = deps.alert
    this.ownerThread = deps.ownerThread
  }

  /** Called by the clock. */
  tick(now: Date): void {
    if (now.getTime() - this.lastSync >= SYNC_EVERY_MS) {
      this.lastSync = now.getTime()
      this.sync(now)
    }
    const paused = this.paused()
    for (const routine of this.enabled()) this.fire(routine, now, paused)
  }

  /** `/routines`. */
  list(): string {
    const rows = this.db.prepare('SELECT routine_id, spec, enabled, switched_off FROM routines ORDER BY routine_id').all()
    if (rows.length === 0 && this.broken.size === 0) return 'No routines. Ask me for one, for example "every weekday at 7:30, brief me on my day".'
    return ['Routines:', ...rows.map((r) => {
      const spec = JSON.parse(String(r.spec)) as RoutineSpec
      const state = Number(r.enabled) === 0 ? 'not loaded' : Number(r.switched_off) === 1 ? 'off' : spec.timing.kind === 'on-watch' ? 'on (runs when a watch fires)' : 'on'
      return `- ${String(r.routine_id)}: ${state}`
    }), ...this.problems().map(p => `- ${p.id}: not loaded (${p.message.slice(0, 100)})`)].join('\n')
  }

  /** `/routine on|off ID`: recorded in os.db; the file is not edited. */
  switch(id: string, on: boolean, now: Date): string {
    const changed = this.db.prepare(`UPDATE routines SET switched_off = ?${on ? ', checked_through = ?' : ''} WHERE routine_id = ?`).run(...[on ? 0 : 1, ...on ? [now.toISOString()] : [], id]).changes
    if (changed === 0) return `No routine ${id}. /routines lists them.`
    this.ledger.append({ kind: on ? 'routine.on' : 'routine.off', actor: 'owner', subject: id })
    return `${id} is ${on ? 'on' : 'off'}.`
  }

  /** Routine files that are present but do not compile. */
  problems(): Array<{ id: string, message: string }> {
    return [...this.broken].map(([id, message]) => ({ id, message })).sort((a, b) => a.id.localeCompare(b.id))
  }

  /** Compiles every routine file; a changed file is a new revision; a gone or broken one is disabled. */
  sync(now: Date): void {
    const files = existsSync(this.dir) ? readdirSync(this.dir).filter(f => f.endsWith('.md')) : []
    const seen = new Set<string>()
    for (const file of files) {
      const id = file.slice(0, -3)
      seen.add(id)
      const text = readFileSync(join(this.dir, file), 'utf8')
      let compiled: CompiledRoutine
      try {
        compiled = compileRoutine(file, text)
      } catch (error) {
        this.disable(id, now)
        this.broken.set(id, error instanceof Error ? error.message : String(error))
        const message = error instanceof Error ? error.message : String(error)
        // One alert per broken version of the file, not per sync.
        const hash = createHash('sha256').update(text).digest('hex').slice(0, 16)
        this.alert(`alert:routine-invalid:${id}:${hash}`, `The routine file ${file} was not loaded: ${message.slice(0, 200)}`)
        continue
      }
      this.broken.delete(id)
      this.upsert(compiled, now)
    }
    for (const id of this.broken.keys()) if (!seen.has(id)) this.broken.delete(id)
    for (const row of this.db.prepare('SELECT routine_id FROM routines WHERE enabled = 1').all()) {
      if (!seen.has(String(row.routine_id))) this.disable(String(row.routine_id), now)
    }
  }

  private upsert(compiled: CompiledRoutine, now: Date): void {
    const { spec, instructions, hash } = compiled
    const existing = this.db.prepare('SELECT revision, content_hash, enabled FROM routines WHERE routine_id = ?').get(spec.id)
    const enabled = spec.enabled ? 1 : 0
    const json = JSON.stringify({ ...spec, instructions })
    if (!existing) {
      this.db.prepare('INSERT INTO routines (routine_id, revision, content_hash, spec, enabled, checked_through, compiled_at) VALUES (?, 1, ?, ?, ?, ?, ?)')
        .run(spec.id, hash, json, enabled, now.toISOString(), now.toISOString())
      this.ledger.append({ kind: 'routine.compiled', actor: 'kernel', subject: spec.id, data: { revision: 1 } })
      return
    }
    if (existing.content_hash === hash && Number(existing.enabled) === enabled) return
    const revision = existing.content_hash === hash ? Number(existing.revision) : Number(existing.revision) + 1
    // Re-enabling starts from now: what fell due while it was off is not owed.
    const restart = Number(existing.enabled) === 0 && enabled === 1
    this.db.prepare(`UPDATE routines SET revision = ?, content_hash = ?, spec = ?, enabled = ?, compiled_at = ?${restart ? ', checked_through = ?' : ''} WHERE routine_id = ?`)
      .run(...[revision, hash, json, enabled, now.toISOString(), ...restart ? [now.toISOString()] : [], spec.id])
    this.ledger.append({ kind: 'routine.compiled', actor: 'kernel', subject: spec.id, data: { revision, enabled: spec.enabled } })
  }

  private disable(id: string, now: Date): void {
    const changed = this.db.prepare('UPDATE routines SET enabled = 0, compiled_at = ? WHERE routine_id = ? AND enabled = 1').run(now.toISOString(), id)
    if (changed.changes === 1) this.ledger.append({ kind: 'routine.disabled', actor: 'kernel', subject: id })
  }

  private enabled(): RoutineRow[] {
    return this.db.prepare('SELECT routine_id, revision, spec, checked_through, compiled_at FROM routines WHERE enabled = 1 AND switched_off = 0').all().map(r => ({
      routineId: String(r.routine_id),
      revision: Number(r.revision),
      spec: JSON.parse(String(r.spec)) as RoutineRow['spec'],
      checkedThrough: new Date(String(r.checked_through)),
      compiledAt: new Date(String(r.compiled_at)),
    }))
  }

  /**
   * Handles what fell due since the routine's cursor. Only the newest occurrence of a final batch
   * runs, and never while paused; every other one is recorded as missed and named in one catch-up
   * line for the batch.
   */
  private fire(routine: RoutineRow, now: Date, paused: boolean): void {
    const from = new Date(Math.max(routine.checkedThrough.getTime(), this.scanned.get(routine.routineId) ?? 0))
    const due = occurrencesBetween(routine.spec.timing, from, now, routine.compiledAt, MAX_OCCURRENCES_PER_BATCH)
    if (due.length === 0) {
      this.scanned.set(routine.routineId, now.getTime())
      return
    }
    // A full batch means more fell due after it: none of this batch is the one to run.
    const newest = due.length < MAX_OCCURRENCES_PER_BATCH && !paused ? due.at(-1)! : null
    const { revision: policyRevision, policy } = this.policy.current()
    transaction(this.db, () => {
      const threadId = this.ownerThread()
      const missed: Date[] = []
      for (const occurrence of due) {
        const at = occurrence.toISOString()
        if (this.db.prepare('SELECT 1 FROM routine_occurrences WHERE routine_id = ? AND occurrence_at = ?').get(routine.routineId, at)) continue
        if (threadId === null) {
          this.record(routine, at, 'skipped', null, 'no owner thread to deliver to yet', now)
          continue
        }
        if (occurrence !== newest) {
          this.record(routine, at, 'missed', null, paused ? 'the kill switch was on' : 'fell due while daemon was asleep or not running', now)
          missed.push(occurrence)
          continue
        }
        let ticketId: string
        try {
          ticketId = this.tickets.createForRoutine({
            routineId: routine.routineId, revision: routine.revision, policyRevision, occurrenceAt: at, threadId,
            title: routine.spec.title ?? routine.routineId, scope: `${routine.spec.scope}\n\nInstructions:\n${routine.spec.instructions}`,
            criteria: routine.spec.criteria, class: routine.spec.class, severity: routine.spec.deliverTo.severity,
            budgetPct: routine.spec.budget.weeklyPct ?? policy.caps.perTicketPct, minutes: routine.spec.budget.minutes,
            egressAllow: routine.spec.allowed ?? policy.tickets.egressAllow,
            ...routine.spec.folder === undefined ? {} : { folder: routine.spec.folder },
          })
        } catch (error) {
          if (!(error instanceof TicketRefused && error.code === 'bad-folder')) throw error
          this.record(routine, at, 'skipped', null, error.message, now)
          this.alert(`routine-folder:${routine.routineId}:${routine.revision}`, `The routine ${routine.routineId} did not run: its folder ${routine.spec.folder} is refused (${error.message}).`)
          continue
        }
        this.attached(ticketId)
        this.record(routine, at, 'ran', ticketId, null, now)
      }
      if (threadId !== null && missed.length > 0) this.catchUp(routine, missed, newest !== null, threadId, policy, paused)
      this.db.prepare('UPDATE routines SET checked_through = ? WHERE routine_id = ?').run(due.at(-1)!.toISOString(), routine.routineId)
    })
  }

  /** One line per batch naming each missed occurrence (never silence, never a duplicate run). */
  private catchUp(routine: RoutineRow, missed: readonly Date[], ran: boolean, threadId: string, policy: ReturnType<PolicyStore['current']>['policy'], paused: boolean): void {
    const format = new Intl.DateTimeFormat('en-GB', { timeZone: timingZone(routine.spec.timing), weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    const shown = missed.slice(0, CATCH_UP_LISTED).map(d => format.format(d))
    const more = missed.length > CATCH_UP_LISTED ? ` and ${missed.length - CATCH_UP_LISTED} more` : ''
    const why = paused ? 'Skipped while daemon was paused' : 'Missed while daemon was asleep or not running'
    try {
      this.outbox.enqueue({
        threadId, purpose: 'digest', severity: routine.spec.deliverTo.severity, idempotencyKey: `catchup:${routine.routineId}:${missed[0]!.toISOString()}`,
        text: `${why}: ${routine.spec.title ?? routine.routineId} (${shown.join('; ')}${more}).${ran ? ' It ran once for the latest time instead.' : ''}`,
      }, policy.gateway, paused)
    } catch (error) {
      if (!(error instanceof OutboxRefused && error.code === 'duplicate')) throw error
    }
  }

  private record(routine: RoutineRow, at: string, status: 'ran' | 'missed' | 'skipped', ticketId: string | null, reason: string | null, now: Date): void {
    this.db.prepare('INSERT INTO routine_occurrences (routine_id, occurrence_at, revision, status, ticket_id, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(routine.routineId, at, routine.revision, status, ticketId, reason, now.toISOString())
    this.ledger.append({ kind: `routine.${status}`, actor: 'clock', subject: routine.routineId, data: { occurrence: at, ...ticketId ? { ticket: ticketId } : {} } })
  }
}

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../db/open-writer.ts'
import { type WatchBearers, registryOf } from '../hands/watch-bearers.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { occurrencesBetween } from '../routines/timing.ts'
import type { SiteRow, Sites } from '../sites/sites.ts'
import { type CompiledWatch, HANDS_PROBES, type WatchSpec, compileWatch } from './compile.ts'
import { type Judged, type Measured, handsCommand, handsValue, judge, runKernelProbe } from './probes.ts'
import { SELF_WATCHES, type SelfCheck } from './self.ts'

/**
 * Watches on the kernel clock. Each due watch runs one probe by code. Runs are
 * silent; only a change of state (`ok → failing` after `failAfter` fails, `failing → ok` after
 * `recoverAfter` passes) reaches the ledger and the owner, as one incident per failure. A probe that
 * cannot run is `unknown` and changes nothing; `unknownAfter` in a row are named once. More than
 * `flapPerDay` changes in a day mute the watch for a day. Nothing runs while paused, and after a
 * sleep a due watch runs once: a watch reports the state now, not the past.
 */

const SYNC_EVERY_MS = 5000
const RUN_LEASE_MS = 120_000

/** A hands-world probe for the relay, on the machine named `site`: a command line, or a fixed path probe. */
export type WatchJob =
  | { readonly jobId: string, readonly watchId: string, readonly site: string, readonly cwd: string, readonly command: string, readonly timeoutSeconds: number, readonly proxyToken?: string }
  | { readonly jobId: string, readonly watchId: string, readonly site: string, readonly measure: { readonly kind: 'disk' | 'file-age', readonly path: string } }
const RUNS_KEPT_DAYS = 30
const DAY_MS = 86_400_000

export type Spec = (WatchSpec & { failAfter: number }) | { id: string, title: string, self: SelfCheck, timing: { kind: 'every', minutes: number }, failAfter: number, recoverAfter: number, deliver: { severity: 'digest' | 'next' } }

interface Row {
  readonly watchId: string
  readonly revision: number
  readonly spec: Spec
  readonly state: 'ok' | 'failing'
  readonly streak: number
  readonly unknownStreak: number
  readonly checkedThrough: Date
  readonly runningSince: string | null
  readonly lastValue: Record<string, unknown> | null
  readonly changes: string[]
  readonly mutedUntil: string | null
  readonly compiledAt: Date
}

export interface WatchDeps {
  readonly db: DatabaseSync
  readonly ledger: Ledger
  readonly policy: PolicyStore
  readonly sites: Sites
  readonly dir: string
  readonly osHome: string
  readonly now: () => Date
  readonly paused: () => boolean
  /** An unprompted owner message; returns false when there is nowhere to send it. */
  readonly tell: (text: string, severity: 'digest' | 'next' | 'interrupt', key: string) => void
  readonly alert: (key: string, text: string) => void
  /** The watch's `then` routine as a Ticket for this incident; returns its id or why not. */
  readonly then: (input: { watchId: string, incidentId: string, routine: string, site: string | null, output: string, command: string | null }) => string | { refused: string }
  readonly selfCheck: (what: SelfCheck) => Measured
  readonly githubToken: () => string | undefined
  /** Why a site's machine cannot run probes now ("laptop offline since 23:10"), or null. */
  readonly offline?: (site: SiteRow) => string | null
}

export class Watches {
  private readonly deps: WatchDeps
  private lastSync = 0
  private readonly broken = new Map<string, string>()
  /** The last probe output of a run, kept in memory for a `then` Ticket. */
  private readonly outputs = new Map<string, string>()
  /** Watches that are due but whose machine is away: no run, no count, shown on /watches. */
  private readonly away = new Map<string, string>()

  constructor(deps: WatchDeps) {
    this.deps = deps
  }

  tick(now: Date): void {
    const policy = this.deps.policy.current().policy.watches
    if (now.getTime() - this.lastSync >= SYNC_EVERY_MS) {
      this.lastSync = now.getTime()
      this.sync(now)
      this.deps.db.prepare('DELETE FROM watch_runs WHERE at < ?').run(new Date(now.getTime() - RUNS_KEPT_DAYS * DAY_MS).toISOString())
    }
    if (!policy.enabled || this.deps.paused()) return
    for (const row of this.rows('WHERE enabled = 1 AND switched_off = 0')) {
      if (row.runningSince !== null) {
        if (now.getTime() - Date.parse(row.runningSince) > RUN_LEASE_MS + 900_000) this.record(row.watchId, { unknown: 'the probe did not report back' })
        continue
      }
      const due = occurrencesBetween(row.spec.timing, row.checkedThrough, now, row.compiledAt, 2000)
      if (due.length === 0) continue
      // A probe on a sleeping machine does not run and is not counted; it runs once when the machine is back.
      const away = this.awayOf(row)
      if (away !== null) {
        this.away.set(row.watchId, away)
        continue
      }
      this.away.delete(row.watchId)
      this.deps.db.prepare('UPDATE watches SET checked_through = ?, running_since = ? WHERE watch_id = ?').run(now.toISOString(), now.toISOString(), row.watchId)
      this.start(row)
    }
  }

  problems(): Array<{ id: string, message: string }> {
    return [...this.broken].map(([id, message]) => ({ id, message }))
  }

  /** Compiles `watches/*.md` and the built-in self-watches; a changed file is a new revision. */
  sync(now: Date): void {
    const dir = this.deps.dir
    const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')) : []
    const seen = new Set<string>(SELF_WATCHES.map(s => s.id))
    for (const self of SELF_WATCHES) this.upsert(self.id, self, 'builtin', true, now)
    const min = this.deps.policy.current().policy.watches.minEveryMinutes
    for (const file of files) {
      const id = file.slice(0, -3)
      seen.add(id)
      const text = readFileSync(join(dir, file), 'utf8')
      let compiled: CompiledWatch
      try {
        compiled = compileWatch(file, text, min)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.broken.set(id, message)
        this.disable(id)
        this.deps.alert(`alert:watch-invalid:${id}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`, `The watch file ${file} was not loaded: ${message.slice(0, 200)}`)
        continue
      }
      this.broken.delete(id)
      this.upsert(compiled.spec.id, compiled.spec, compiled.hash, compiled.spec.enabled, now)
    }
    for (const row of this.deps.db.prepare('SELECT watch_id FROM watches WHERE enabled = 1').all()) {
      if (!seen.has(String(row.watch_id))) this.disable(String(row.watch_id))
    }
  }

  /** The relay's work: hands-world probes waiting to run. */
  claimJobs(max: number, bearers?: WatchBearers): WatchJob[] {
    const at = this.deps.now()
    const stale = new Date(at.getTime() - RUN_LEASE_MS).toISOString()
    return this.deps.db.prepare("SELECT job_id, watch_id, request FROM watch_jobs WHERE state = 'queued' OR (state = 'claimed' AND claimed_at < ?) ORDER BY created_at LIMIT ?").all(stale, max).map((r) => {
      this.deps.db.prepare("UPDATE watch_jobs SET state = 'claimed', claimed_at = ? WHERE job_id = ?").run(at.toISOString(), String(r.job_id))
      const { egress, ...request } = JSON.parse(String(r.request)) as Omit<WatchJob, 'jobId' | 'watchId' | 'site'> & { site?: string, egress?: string[], timeoutSeconds?: number }
      const watchId = String(r.watch_id)
      // A run that needs the network gets a proxy bearer for that run only.
      const proxyToken = egress !== undefined && egress.length > 0 && bearers !== undefined ? bearers.mint(watchId, egress, request.timeoutSeconds ?? 300) : undefined
      // Jobs queued before machines existed name no machine: they run on this one.
      return { ...request, jobId: String(r.job_id), watchId, site: request.site ?? this.deps.sites.machine().name, ...proxyToken ? { proxyToken } : {} } as WatchJob
    })
  }

  completeJob(jobId: string, run: { exitCode: number | null, output: string, timedOut: boolean, ms: number } | { measured: Record<string, number> | null } | { error: string }): void {
    const job = this.deps.db.prepare("SELECT watch_id FROM watch_jobs WHERE job_id = ? AND state != 'done'").get(jobId)
    if (job === undefined) return
    this.deps.db.prepare("UPDATE watch_jobs SET state = 'done', done_at = ? WHERE job_id = ?").run(this.deps.now().toISOString(), jobId)
    const row = this.row(String(job.watch_id))
    if (row === null || 'self' in row.spec) return
    if ('measured' in run) return this.record(row.watchId, run.measured === null ? { unknown: 'the path is not there' } : { value: run.measured })
    this.record(row.watchId, 'error' in run ? { unknown: run.error.slice(0, 200) } : handsValue(row.spec.probe, run))
  }

  /** `/watches`. */
  list(): string {
    const rows = this.rows("WHERE enabled = 1 AND watch_id NOT LIKE 'self-%'")
    const broken = this.problems()
    if (rows.length === 0 && broken.length === 0) return 'No watches. Ask me to watch something, or /adopt a folder for the starter pack.'
    const open = new Set(this.deps.db.prepare('SELECT watch_id FROM incidents WHERE closed_at IS NULL').all().map(r => String(r.watch_id)))
    return [
      'Watches:',
      ...rows.map(r => `- ${r.watchId}: ${this.isOff(r.watchId) ? 'off' : open.has(r.watchId) ? 'FAILING' : r.state}${r.unknownStreak > 0 ? ` (${r.unknownStreak} runs could not happen)` : ''}${this.away.has(r.watchId) ? `; cannot run: ${this.away.get(r.watchId)!}` : ''}`),
      ...broken.map(b => `- ${b.id}: not loaded (${b.message.slice(0, 100)})`),
    ].join('\n')
  }

  /** `/watch on|off ID`: recorded in os.db; the file is not edited. */
  switch(id: string, on: boolean): string {
    const changed = this.deps.db.prepare('UPDATE watches SET switched_off = ?, checked_through = ? WHERE watch_id = ? AND enabled = 1').run(on ? 0 : 1, this.deps.now().toISOString(), id).changes
    if (changed === 0) return `No watch ${id}. /watches lists them.`
    this.deps.ledger.append({ kind: on ? 'watch.on' : 'watch.off', actor: 'owner', subject: id })
    return `${id} is ${on ? 'on' : 'off'}.`
  }

  /** Watches waiting for a machine that is away, by machine name. */
  waitingOn(machine: string): number {
    return [...this.away.values()].filter(text => text.startsWith(`${machine} `)).length
  }

  /** Null unless the probe runs on a site's machine and that machine is away. */
  private awayOf(row: Row): string | null {
    const spec = row.spec
    if ('self' in spec || spec.site === undefined || this.deps.offline === undefined) return null
    const onSite = HANDS_PROBES.has(spec.probe.kind) || spec.probe.kind === 'disk' || spec.probe.kind === 'file-age'
    const site = onSite ? this.deps.sites.byName(spec.site) : null
    return site === null ? null : this.deps.offline(site)
  }

  private isOff(id: string): boolean {
    return Number(this.deps.db.prepare('SELECT switched_off FROM watches WHERE watch_id = ?').get(id)?.switched_off ?? 0) === 1
  }

  private start(row: Row): void {
    const spec = row.spec
    if ('self' in spec) return this.record(row.watchId, this.deps.selfCheck(spec.self))
    const site = spec.site === undefined ? null : this.deps.sites.byName(spec.site)
    if (spec.site !== undefined && (site === null || site.path === null)) return this.record(row.watchId, { unknown: `site ${spec.site} is not known` })
    if (HANDS_PROBES.has(spec.probe.kind)) {
      const layout = site === null ? null : this.deps.sites.facts.get(site.siteId, 'layout', 'layout')
      const machine = site === null ? this.deps.sites.machine() : this.deps.sites.machineOf(site)
      const packageManager = (layout?.value.packageManager as string | null | undefined) ?? null
      const command = handsCommand(spec.probe, packageManager, machine.platform ?? process.platform)
      if (command === null) return this.record(row.watchId, { unknown: 'no package manager was measured for this site' })
      const timeoutSeconds = spec.probe.kind === 'command' ? spec.probe.timeoutSeconds : 300
      this.deps.db.prepare("INSERT INTO watch_jobs (job_id, watch_id, request, state, created_at) VALUES (?, ?, ?, 'queued', ?)")
        .run(uuidv7(this.deps.now().getTime()), row.watchId, JSON.stringify({ site: machine.name, cwd: site!.path, command, timeoutSeconds, ...spec.probe.kind === 'deps' ? { egress: registryOf(packageManager) } : {} }), this.deps.now().toISOString())
      return
    }
    // A path on another machine is measured there; this machine's, by the kernel.
    if ((spec.probe.kind === 'disk' || spec.probe.kind === 'file-age') && site !== null && !this.deps.sites.isLocal(site)) {
      const path = spec.probe.path ?? site.path!
      this.deps.db.prepare("INSERT INTO watch_jobs (job_id, watch_id, request, state, created_at) VALUES (?, ?, ?, 'queued', ?)")
        .run(uuidv7(this.deps.now().getTime()), row.watchId, JSON.stringify({ site: this.deps.sites.machineOf(site).name, measure: { kind: spec.probe.kind, path } }), this.deps.now().toISOString())
      return
    }
    void runKernelProbe(spec.probe, { sitePath: site?.path ?? null, osHome: this.deps.osHome, githubToken: this.deps.githubToken })
      .then(measured => this.record(row.watchId, measured))
      .catch(error => this.record(row.watchId, { unknown: String(error).slice(0, 200) }))
  }

  /** One run's result through the state machine. */
  record(watchId: string, measured: Measured): void {
    const row = this.row(watchId)
    if (row === null) return
    const spec = row.spec
    const judged: Judged = 'self' in spec
      ? ('unknown' in measured ? { result: 'unknown', value: null, detail: measured.unknown } : { result: measured.value.ok === true ? 'ok' : 'fail', value: measured.value, detail: String(measured.value.detail ?? '') })
      : judge(spec, measured, row.lastValue)
    if ('output' in measured && measured.output !== undefined) this.outputs.set(watchId, measured.output)
    const now = this.deps.now()
    const at = now.toISOString()
    const policy = this.deps.policy.current().policy.watches
    transaction(this.deps.db, () => {
      this.deps.db.prepare('INSERT INTO watch_runs (run_id, watch_id, revision, result, value, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(uuidv7(now.getTime()), watchId, row.revision, judged.result, judged.value === null ? null : JSON.stringify(judged.value), judged.detail.slice(0, 500), at)
      if (judged.result === 'unknown') {
        const streak = row.unknownStreak + 1
        this.deps.db.prepare('UPDATE watches SET unknown_streak = ?, running_since = NULL WHERE watch_id = ?').run(streak, watchId)
        if (streak === policy.unknownAfter) this.deps.tell(`Watch ${title(spec)} could not run ${streak} times in a row: ${judged.detail.slice(0, 160)}.`, 'digest', `watch-unknown:${watchId}:${at.slice(0, 10)}`)
        return
      }
      const failing = judged.result === 'fail'
      const toward = (row.state === 'ok') === failing
      const streak = toward ? row.streak + 1 : 0
      const flips = toward && streak >= (row.state === 'ok' ? spec.failAfter : spec.recoverAfter)
      this.deps.db.prepare('UPDATE watches SET streak = ?, unknown_streak = 0, last_value = ?, running_since = NULL WHERE watch_id = ?')
        .run(flips ? 0 : streak, JSON.stringify(judged.value), watchId)
      if (flips) this.change(row, failing ? 'failing' : 'ok', judged, now)
    })
  }

  private change(row: Row, to: 'ok' | 'failing', judged: Judged, now: Date): void {
    const at = now.toISOString()
    const policy = this.deps.policy.current().policy.watches
    const recent = [...row.changes.filter(c => Date.parse(c) > now.getTime() - DAY_MS), at]
    const muted = row.mutedUntil !== null && row.mutedUntil > at
    const mute = !muted && recent.length > policy.flapPerDay
    this.deps.db.prepare('UPDATE watches SET state = ?, changes = ?, muted_until = ? WHERE watch_id = ?')
      .run(to, JSON.stringify(recent), mute ? new Date(now.getTime() + DAY_MS).toISOString() : row.mutedUntil, row.watchId)
    const name = title(row.spec)
    if (mute) this.deps.tell(`Watch ${name} changed state ${recent.length} times today; I won't report its changes until tomorrow.`, 'digest', `watch-muted:${row.watchId}:${at.slice(0, 10)}`)
    const quiet = muted || mute
    if (to === 'failing') {
      const incidentId = uuidv7(now.getTime())
      this.deps.db.prepare('INSERT INTO incidents (incident_id, watch_id, opened_at, open_value) VALUES (?, ?, ?, ?)').run(incidentId, row.watchId, at, JSON.stringify(judged.value))
      this.deps.ledger.append({ kind: 'watch.failing', actor: 'clock', subject: row.watchId, data: { incidentId, detail: judged.detail.slice(0, 200) } })
      const thenNote = this.openThen(row, incidentId)
      if (!quiet) this.deps.tell(`${name} is failing: ${judged.detail.slice(0, 160)}.${thenNote}`, severity(row.spec), `watch:${row.watchId}:${incidentId}:open`)
      return
    }
    const open = this.deps.db.prepare('SELECT incident_id, opened_at FROM incidents WHERE watch_id = ? AND closed_at IS NULL').get(row.watchId)
    if (open === undefined) return
    this.deps.db.prepare('UPDATE incidents SET closed_at = ?, close_value = ? WHERE incident_id = ?').run(at, JSON.stringify(judged.value), String(open.incident_id))
    this.deps.ledger.append({ kind: 'watch.recovered', actor: 'clock', subject: row.watchId, data: { incidentId: String(open.incident_id) } })
    if (!quiet) this.deps.tell(`${name} recovered after ${duration(now.getTime() - Date.parse(String(open.opened_at)))}.`, severity(row.spec), `watch:${row.watchId}:${String(open.incident_id)}:close`)
  }

  /** One `then` Ticket per incident, at most `maxPerWeek` per watch. */
  private openThen(row: Row, incidentId: string): string {
    const spec = row.spec
    if ('self' in spec || spec.then === undefined) return ''
    const since = new Date(this.deps.now().getTime() - 7 * DAY_MS).toISOString()
    const used = Number(this.deps.db.prepare('SELECT COUNT(*) AS n FROM incidents WHERE watch_id = ? AND ticket_id IS NOT NULL AND opened_at >= ?').get(row.watchId, since)!.n)
    if (used >= spec.then.maxPerWeek) return ` Routine ${spec.then.routine} already ran ${used} times this week; not again.`
    const opened = this.deps.then({
      watchId: row.watchId, incidentId, routine: spec.then.routine, site: spec.site ?? null, output: this.outputs.get(row.watchId) ?? '',
      command: spec.probe.kind === 'command' ? spec.probe.run : null,
    })
    if (typeof opened !== 'string') return ` Routine ${spec.then.routine} did not start: ${opened.refused}.`
    this.deps.db.prepare('UPDATE incidents SET ticket_id = ? WHERE incident_id = ?').run(opened, incidentId)
    return ` Looking into it: routine ${spec.then.routine}.`
  }

  private upsert(id: string, spec: Spec, hash: string, enabled: boolean, now: Date): void {
    const existing = this.deps.db.prepare('SELECT revision, content_hash, enabled FROM watches WHERE watch_id = ?').get(id)
    const on = enabled ? 1 : 0
    if (!existing) {
      this.deps.db.prepare('INSERT INTO watches (watch_id, revision, content_hash, spec, enabled, checked_through, compiled_at) VALUES (?, 1, ?, ?, ?, ?, ?)')
        .run(id, hash, JSON.stringify(spec), on, now.toISOString(), now.toISOString())
      if (hash !== 'builtin') this.deps.ledger.append({ kind: 'watch.compiled', actor: 'kernel', subject: id, data: { revision: 1 } })
      return
    }
    if (existing.content_hash === hash && Number(existing.enabled) === on) return
    const revision = existing.content_hash === hash ? Number(existing.revision) : Number(existing.revision) + 1
    this.deps.db.prepare('UPDATE watches SET revision = ?, content_hash = ?, spec = ?, enabled = ?, compiled_at = ?, checked_through = ? WHERE watch_id = ?')
      .run(revision, hash, JSON.stringify(spec), on, now.toISOString(), now.toISOString(), id)
    this.deps.ledger.append({ kind: 'watch.compiled', actor: 'kernel', subject: id, data: { revision, enabled } })
  }

  private disable(id: string): void {
    if (this.deps.db.prepare('UPDATE watches SET enabled = 0 WHERE watch_id = ? AND enabled = 1').run(id).changes === 1) {
      this.deps.ledger.append({ kind: 'watch.disabled', actor: 'kernel', subject: id })
    }
  }

  private row(id: string): Row | null {
    return this.rows('WHERE watch_id = ?', id)[0] ?? null
  }

  private rows(where: string, ...params: string[]): Row[] {
    return this.deps.db.prepare(`SELECT * FROM watches ${where} ORDER BY watch_id`).all(...params).map(r => ({
      watchId: String(r.watch_id), revision: Number(r.revision), spec: JSON.parse(String(r.spec)) as Spec,
      state: String(r.state) as Row['state'], streak: Number(r.streak), unknownStreak: Number(r.unknown_streak),
      checkedThrough: new Date(String(r.checked_through)), runningSince: r.running_since === null ? null : String(r.running_since),
      lastValue: r.last_value === null ? null : JSON.parse(String(r.last_value)) as Record<string, unknown>,
      changes: JSON.parse(String(r.changes)) as string[], mutedUntil: r.muted_until === null ? null : String(r.muted_until),
      compiledAt: new Date(String(r.compiled_at)),
    }))
  }
}

function title(spec: Spec): string {
  return spec.title ?? spec.id
}

function severity(spec: Spec): 'digest' | 'next' | 'interrupt' {
  return spec.deliver.severity
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

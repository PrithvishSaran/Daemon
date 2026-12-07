import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { type CodeRun, type LegObservation, SITE_NAME, type SiteLayoutMeasured, type SitesPolicy, type ToolsProbe } from '@daemon/contract'
import { siteId, uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { Facts } from './facts.ts'
import { type SiteLayout, measureLayout } from '@daemon/site-probes'

/**
 * Sites and their field notes. The machine is one site; a folder becomes a
 * site the first time it is attached to a Ticket. Facts come from four places, all code: the site
 * probe (file presence and script names), the hands daemon's `tools` probe, what legs ran into
 * (read from their session logs by the host), and command criteria that passed under a signed
 * contract. Nothing here runs a command a worker chose.
 */

export interface SiteRow {
  readonly siteId: string
  readonly name: string
  readonly kind: 'machine' | 'repo'
  readonly path: string | null
  readonly adopted: boolean
  readonly manifestHash: string | null
  readonly probedAt: string | null
  /** A machine site: the install it is. */
  readonly installId: string | null
  /** A repo site: the machine site it is on. */
  readonly machineId: string | null
  /** A machine site: `win32`, `linux`; picks the shell of hands command lines. */
  readonly platform: string | null
  /** A repo site on a remote machine: what that machine offered. */
  readonly access: 'read' | 'write' | null
}

const DAY_MS = 86_400_000
/** A full machine probe runs at boot and then once a day. */
const MACHINE_PROBE_MS = DAY_MS
/** A claimed probe the host never answered is offered again. */
const PROBE_LEASE_MS = 120_000
/** Limits and tried-but-missing tools are shown this long after they were last seen. */
const SIGHTING_DAYS = 30
const MAX_COMMAND_LINE = 200

export class Sites {
  readonly facts: Facts
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: () => SitesPolicy
  private readonly now: () => Date
  /** This install's id (`os.yaml`): the machine site whose hands are local. */
  readonly installId: string

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date, installId: string }) {
    this.db = deps.db
    this.installId = deps.installId
    this.ledger = deps.ledger
    this.policy = () => deps.policy.current().policy.sites
    this.now = deps.now
    this.facts = new Facts(deps.db, deps.now)
  }

  /**
   * The machine this install runs on, found by install id. A machine row from
   * before migration 0028 is this install's and gets the id; on a state that arrived from another
   * install the old row stays that machine (now remote) and this one gets a row of its own.
   */
  machine(): SiteRow {
    const row = this.db.prepare("SELECT * FROM sites WHERE kind = 'machine' AND install_id = ?").get(this.installId)
    if (row !== undefined) return toSite(row)
    const legacy = this.db.prepare("SELECT site_id FROM sites WHERE kind = 'machine' AND install_id IS NULL").get()
    if (legacy !== undefined) {
      const id = String(legacy.site_id)
      this.db.prepare('UPDATE sites SET install_id = ?, platform = ? WHERE site_id = ?').run(this.installId, process.platform, id)
      this.db.prepare("UPDATE sites SET machine_id = ? WHERE kind = 'repo' AND machine_id IS NULL").run(id)
      return this.byId(id)!
    }
    const id = siteId()
    const name = this.db.prepare("SELECT 1 FROM sites WHERE name = 'machine'").get() === undefined ? 'machine' : this.uniqueName(`machine-${this.installId.slice(-4)}`)
    this.db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at, install_id, platform) VALUES (?, ?, 'machine', NULL, 1, ?, ?, ?)")
      .run(id, name, this.now().toISOString(), this.installId, process.platform)
    this.db.prepare("UPDATE sites SET machine_id = ? WHERE kind = 'repo' AND machine_id IS NULL").run(id)
    this.ledger.append({ kind: 'site.created', actor: 'kernel', subject: id, data: { name, kind: 'machine', installId: this.installId } })
    return this.byId(id)!
  }

  /** True for this install's own machine, and for a repo site on it. */
  isLocal(site: SiteRow): boolean {
    return site.kind === 'machine' ? site.installId === this.installId : site.machineId === null || site.machineId === this.machine().siteId
  }

  /** The machine a site is on (itself, for a machine site). */
  machineOf(site: SiteRow): SiteRow {
    if (site.kind === 'machine') return site
    return (site.machineId === null ? null : this.byId(site.machineId)) ?? this.machine()
  }

  /** The machine a Ticket's legs run on: its folder's machine, or this install's. */
  execSite(ticketId: string): SiteRow {
    const row = this.db.prepare('SELECT exec_site_id, site_id FROM tickets WHERE ticket_id = ?').get(ticketId)
    if (row?.exec_site_id != null) return this.byId(String(row.exec_site_id)) ?? this.machine()
    // A Ticket from before 0028 recorded no machine: it runs where its repo site is, which after a
    // move of the brain is not this install.
    const site = row?.site_id == null ? null : this.byId(String(row.site_id))
    return (site?.kind === 'repo' && site.machineId !== null ? this.byId(site.machineId) : null) ?? this.machine()
  }

  /**
   * The site of a folder another machine offered: on that machine, with the access it was
   * offered with. Its files are measured there; the brain only keeps the path as a string.
   */
  forRemoteFolder(machine: SiteRow, folder: { name: string, path: string, access: 'read' | 'write' }): SiteRow {
    const row = this.db.prepare("SELECT * FROM sites WHERE kind = 'repo' AND machine_id = ? AND path = ?").get(machine.siteId, folder.path)
    if (row !== undefined) {
      const site = toSite(row)
      if (site.access !== folder.access) this.db.prepare('UPDATE sites SET access = ? WHERE site_id = ?').run(folder.access, site.siteId)
      return this.byId(site.siteId)!
    }
    const id = siteId()
    const name = this.uniqueName(SITE_NAME.test(folder.name) && folder.name !== 'machine' ? folder.name : `site-${folder.name}`.slice(0, 36))
    this.db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at, machine_id, access) VALUES (?, ?, 'repo', ?, 0, ?, ?, ?)")
      .run(id, name, folder.path, this.now().toISOString(), machine.siteId, folder.access)
    this.ledger.append({ kind: 'site.created', actor: 'kernel', subject: id, data: { name, kind: 'repo', path: folder.path, machine: machine.name, access: folder.access } })
    const site = this.byId(id)!
    this.measure(site)
    return site
  }

  /** A Ticket with no folder runs on the machine the owner's Desk named. */
  runOn(ticketId: string, machineName: string): void {
    const machine = this.byName(machineName)
    if (machine === null || machine.kind !== 'machine') throw new Error(`no machine ${machineName}; /sites lists them`)
    this.db.prepare('UPDATE tickets SET exec_site_id = ? WHERE ticket_id = ? AND site_id IS NULL').run(machine.siteId, ticketId)
  }

  /** The machine row of another install, created on its first pairing; the platform comes from its hello. */
  remoteMachine(installId: string, name: string, platform: string | null): SiteRow {
    if (installId === this.installId) throw new Error('this install cannot be a site of itself')
    const row = this.db.prepare("SELECT * FROM sites WHERE kind = 'machine' AND install_id = ?").get(installId)
    if (row !== undefined) {
      const site = toSite(row)
      if (site.name !== name) this.rename(site, name)
      if (platform !== null) this.db.prepare('UPDATE sites SET platform = ? WHERE site_id = ?').run(platform, site.siteId)
      return this.byId(site.siteId)!
    }
    if (this.byName(name) !== null) throw new Error(`a site is already named ${name}`)
    const id = siteId()
    this.db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at, install_id, platform) VALUES (?, ?, 'machine', NULL, 1, ?, ?, ?)")
      .run(id, name, this.now().toISOString(), installId, platform)
    this.ledger.append({ kind: 'site.created', actor: 'kernel', subject: id, data: { name, kind: 'machine', installId } })
    return this.byId(id)!
  }

  /**
   * A new name for a site. House rules scoped by the old name follow it, so a rule kept for the
   * laptop's machine before a move still reaches laptop Tickets after it.
   */
  rename(site: SiteRow, name: string): void {
    if (!SITE_NAME.test(name)) throw new Error(`${name} is not a site name`)
    if (this.byName(name) !== null) throw new Error(`a site is already named ${name}`)
    this.db.prepare('UPDATE sites SET name = ? WHERE site_id = ?').run(name, site.siteId)
    for (const rule of this.db.prepare('SELECT rule_id, scope FROM house_rules').all()) {
      const scope = JSON.parse(String(rule.scope)) as { sites?: string[] }
      if (!scope.sites?.includes(site.name)) continue
      scope.sites = scope.sites.map(n => (n === site.name ? name : n))
      this.db.prepare('UPDATE house_rules SET scope = ? WHERE rule_id = ?').run(JSON.stringify(scope), String(rule.rule_id))
    }
    this.ledger.append({ kind: 'site.renamed', actor: 'kernel', subject: site.siteId, data: { from: site.name, to: name } })
  }

  byId(id: string): SiteRow | null {
    const row = this.db.prepare('SELECT * FROM sites WHERE site_id = ?').get(id)
    return row === undefined ? null : toSite(row)
  }

  byName(name: string): SiteRow | null {
    const row = this.db.prepare('SELECT * FROM sites WHERE name = ? AND retired_at IS NULL').get(name)
    return row === undefined ? null : toSite(row)
  }

  /** The site of an attached folder (already checked by `attach.ts`), created and measured on first use. */
  forFolder(path: string): SiteRow {
    const row = this.db.prepare('SELECT * FROM sites WHERE path = ?').get(path)
    if (row !== undefined) return toSite(row)
    const id = siteId()
    const name = this.freeName(path)
    this.db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at, machine_id) VALUES (?, ?, 'repo', ?, 0, ?, ?)").run(id, name, path, this.now().toISOString(), this.machine().siteId)
    this.ledger.append({ kind: 'site.created', actor: 'kernel', subject: id, data: { name, kind: 'repo', path } })
    const site = this.byId(id)!
    this.measure(site)
    return this.byId(id)!
  }

  /** A Ticket on an attached folder works on that folder's site; others on the machine only. */
  attachTicket(ticketId: string): SiteRow | null {
    const row = this.db.prepare('SELECT attach_path FROM tickets WHERE ticket_id = ?').get(ticketId)
    if (row === undefined || row.attach_path === null) return null
    const site = this.forFolder(String(row.attach_path))
    this.db.prepare('UPDATE tickets SET site_id = ?, exec_site_id = ? WHERE ticket_id = ?').run(site.siteId, site.machineId ?? this.machine().siteId, ticketId)
    return site
  }

  ofTicket(ticketId: string): SiteRow | null {
    const row = this.db.prepare('SELECT site_id FROM tickets WHERE ticket_id = ?').get(ticketId)
    return row === undefined || row.site_id === null ? null : this.byId(String(row.site_id))
  }

  /**
   * The site probe: layout and declared commands. A changed manifest or lockfile demotes every
   * proven command to `declared` (or retires it), so a stale "verified" is never shown.
   */
  measure(site: SiteRow): void {
    if (site.kind !== 'repo' || site.path === null) return
    // A folder on another machine is measured there, by its hands daemon.
    if (!this.isLocal(site)) return this.requestLayout(site)
    if (!existsSync(site.path)) return
    this.applyLayout(site, measureLayout(site.path))
  }

  private requestLayout(site: SiteRow): void {
    const open = this.db.prepare("SELECT 1 FROM probe_jobs WHERE kind = 'layout' AND site_id = ? AND state IN ('queued', 'claimed')").get(site.siteId)
    if (open !== undefined) return
    this.db.prepare("INSERT INTO probe_jobs (job_id, site_id, kind, request, state, created_at) VALUES (?, ?, 'layout', ?, 'queued', ?)")
      .run(uuidv7(this.now().getTime()), site.siteId, JSON.stringify({ path: site.path }), this.now().toISOString())
  }

  private applyLayout(site: SiteRow, measured: SiteLayout | SiteLayoutMeasured): void {
    const changed = site.manifestHash !== null && site.manifestHash !== measured.manifestHash
    const expires = this.after(this.policy().layoutTtlDays)
    this.facts.put(site.siteId, 'layout', 'layout', { ...measured.layout }, 'probe', expires)
    const declared = new Map(measured.declared.map(d => [d.line, d.purpose]))
    for (const fact of this.facts.live(site.siteId, 'command')) {
      if (declared.has(fact.key) ? changed && fact.source !== 'declared' : changed || fact.source !== 'verified') this.facts.retire(fact.factId)
    }
    for (const [line, purpose] of declared) {
      const current = this.facts.get(site.siteId, 'command', line)
      if (current === null || current.source === 'declared') this.facts.put(site.siteId, 'command', line, { purpose, line }, 'declared', expires)
    }
    this.db.prepare('UPDATE sites SET manifest_hash = ?, probed_at = ? WHERE site_id = ?').run(measured.manifestHash, this.now().toISOString(), site.siteId)
    if (changed) this.ledger.append({ kind: 'site.manifest-changed', actor: 'kernel', subject: site.siteId, data: { name: site.name } })
  }

  /** Queues a `tools` probe for the host to run in a machine's hands world (this install's by default). */
  requestTools(names: readonly string[], full: boolean, machine: SiteRow = this.machine()): void {
    const open = this.db.prepare("SELECT request FROM probe_jobs WHERE state IN ('queued', 'claimed') AND site_id = ?").all(machine.siteId)
      .map(r => JSON.parse(String(r.request)) as { names: string[], full: boolean })
    if (full ? open.some(r => r.full) : names.every(n => open.some(r => r.full || r.names.includes(n)))) return
    this.db.prepare("INSERT INTO probe_jobs (job_id, site_id, kind, request, state, created_at) VALUES (?, ?, 'tools', ?, 'queued', ?)")
      .run(uuidv7(this.now().getTime()), machine.siteId, JSON.stringify({ names: full ? [...this.policy().tools] : [...names], full }), this.now().toISOString())
  }

  /** Probes for the relay, each naming the machine whose hands run it. */
  claimProbes(max: number): Array<{ jobId: string, site: string, kind: 'tools', names: string[] } | { jobId: string, site: string, kind: 'layout', path: string } | { jobId: string, site: string, kind: 'egress', proxyPort: number }> {
    const at = this.now()
    const stale = new Date(at.getTime() - PROBE_LEASE_MS).toISOString()
    const rows = this.db.prepare("SELECT job_id, site_id, kind, request FROM probe_jobs WHERE state = 'queued' OR (state = 'claimed' AND claimed_at < ?) ORDER BY created_at LIMIT ?").all(stale, max)
    const claim = this.db.prepare("UPDATE probe_jobs SET state = 'claimed', claimed_at = ? WHERE job_id = ?")
    return rows.map((r) => {
      claim.run(at.toISOString(), String(r.job_id))
      const target = this.byId(String(r.site_id))
      const site = target === null ? this.machine().name : this.machineOf(target).name
      const request = JSON.parse(String(r.request)) as { names?: string[], path?: string, proxyPort?: number }
      if (r.kind === 'egress') return { jobId: String(r.job_id), site, kind: 'egress' as const, proxyPort: Number(request.proxyPort) }
      return r.kind === 'layout'
        ? { jobId: String(r.job_id), site, kind: 'layout' as const, path: String(request.path) }
        : { jobId: String(r.job_id), site, kind: 'tools' as const, names: request.names ?? [] }
    })
  }

  completeProbe(jobId: string, result: { probe: ToolsProbe } | { layout: SiteLayoutMeasured | null } | { error: string }): void {
    const job = this.db.prepare("SELECT site_id, request, state FROM probe_jobs WHERE job_id = ?").get(jobId)
    if (job === undefined || job.state === 'done' || job.state === 'failed') return
    const at = this.now().toISOString()
    if ('error' in result || ('layout' in result && result.layout === null)) {
      const detail = 'error' in result ? result.error.slice(0, 2000) : 'the folder is not there'
      this.db.prepare("UPDATE probe_jobs SET state = 'failed', done_at = ?, detail = ? WHERE job_id = ?").run(at, detail, jobId)
      return
    }
    if ('layout' in result) {
      const target = this.byId(String(job.site_id))
      if (target !== null) this.applyLayout(target, result.layout!)
      this.db.prepare("UPDATE probe_jobs SET state = 'done', done_at = ? WHERE job_id = ?").run(at, jobId)
      return
    }
    const site = String(job.site_id)
    const { full } = JSON.parse(String(job.request)) as { full: boolean }
    const { probe } = result
    if (full) {
      this.facts.put(site, 'os', 'os', { ...probe.os }, 'probe', null)
      for (const shell of probe.shells) this.facts.put(site, 'shell', shell.role, { ...shell }, 'probe', null)
    }
    const tried = this.recentSightings(site, 'tool-missing')
    for (const tool of probe.tools) {
      // An absent tool nobody tried to use stays only as long as the probe that found it absent.
      const expires = tool.present || !tried.has(tool.name) ? null : this.after(SIGHTING_DAYS)
      this.facts.put(site, 'tool', tool.name, { ...tool }, 'probe', expires)
    }
    this.db.prepare("UPDATE probe_jobs SET state = 'done', done_at = ? WHERE job_id = ?").run(at, jobId)
    if (full) this.db.prepare('UPDATE sites SET probed_at = ? WHERE site_id = ?').run(at, site)
  }

  /**
   * What a leg ran into, read from its session log by the host. A command counts only
   * when it equals a declared line of the leg's own site; a limit becomes a fact after
   * `limitAfter` different legs; a missing tool triggers a probe for that name.
   */
  observe(legId: string, dshSessionId: string | null, observation: LegObservation): { commands: number, limits: number, probes: number } {
    const leg = this.db.prepare('SELECT ticket_id FROM legs WHERE leg_id = ?').get(legId)
    if (leg === undefined) throw new Error(`unknown leg ${legId}`)
    if (dshSessionId !== null) this.db.prepare('UPDATE legs SET dsh_session_id = ? WHERE leg_id = ?').run(dshSessionId, legId)
    const site = this.ofTicket(String(leg.ticket_id))
    const execMachine = this.execSite(String(leg.ticket_id))
    const machine = execMachine.siteId
    let commands = 0
    if (site !== null) {
      for (const run of observation.commands) {
        const fact = this.facts.get(site.siteId, 'command', run.line.trim())
        if (fact === null || fact.source === 'verified') continue
        const value = { purpose: fact.value.purpose, line: fact.key, exit: 0, seconds: Math.round(run.ms / 1000) }
        const expires = this.after(this.policy().layoutTtlDays)
        if (fact.source === 'observed') this.facts.refresh(fact.factId, value, expires)
        else this.facts.put(site.siteId, 'command', fact.key, value, 'observed', expires)
        commands++
      }
    }
    let limits = 0
    for (const limit of new Set(observation.limits)) {
      const legs = this.sight(machine, 'limit', limit, legId)
      if (legs >= this.policy().limitAfter) {
        const fact = this.facts.get(machine, 'limit', limit)
        if (fact === null) this.facts.put(machine, 'limit', limit, { class: limit, legs }, 'observed', this.after(SIGHTING_DAYS))
        else this.facts.refresh(fact.factId, { class: limit, legs }, this.after(SIGHTING_DAYS))
        limits++
      }
    }
    const missing = [...new Set(observation.missing)]
    for (const name of missing) this.sight(machine, 'tool-missing', name, legId)
    if (missing.length > 0) this.requestTools(missing, false, execMachine)
    return { commands, limits, probes: missing.length }
  }

  /** Command criteria that passed in the checker's code run under a signed contract become `verified`. */
  verified(ticketId: string, runs: readonly CodeRun[]): number {
    const site = this.ofTicket(ticketId)
    if (site === null) return 0
    let stored = 0
    for (const run of runs) {
      const line = run.command.trim()
      if (run.exitCode !== 0 || run.timedOut || line.length > MAX_COMMAND_LINE || !/^[\x20-\x7e]+$/.test(line)) continue
      const purpose = this.facts.get(site.siteId, 'command', line)?.value.purpose ?? 'check'
      this.facts.put(site.siteId, 'command', line, { purpose, line, exit: 0 }, 'verified', this.after(this.policy().commandTtlDays))
      stored++
    }
    if (stored > 0) this.ledger.append({ kind: 'site.verified', actor: 'kernel', subject: site.siteId, data: { ticketId, commands: stored } })
    return stored
  }

  /** Clock work: the machine probe at boot and daily, and expiry. */
  tick(at: Date): void {
    if (!this.policy().notes) return
    const machine = this.machine()
    if (machine.probedAt === null || at.getTime() - Date.parse(machine.probedAt) >= MACHINE_PROBE_MS) this.requestTools([], true)
    this.facts.expire()
  }

  /** Names of tools tried and missing in the last 30 days, newest first. */
  recentSightings(siteIdValue: string, kind: 'tool-missing' | 'limit'): Map<string, string> {
    const since = new Date(this.now().getTime() - SIGHTING_DAYS * DAY_MS).toISOString()
    const rows = this.db.prepare('SELECT key, MAX(seen_at) AS at FROM site_sightings WHERE site_id = ? AND kind = ? AND seen_at >= ? GROUP BY key ORDER BY at DESC').all(siteIdValue, kind, since)
    return new Map(rows.map(r => [String(r.key), String(r.at)]))
  }

  /** Records one sighting; returns how many different legs have seen it. */
  private sight(site: string, kind: 'limit' | 'tool-missing', key: string, legId: string): number {
    this.db.prepare('INSERT OR IGNORE INTO site_sightings (site_id, kind, key, leg_id, seen_at) VALUES (?, ?, ?, ?, ?)').run(site, kind, key, legId, this.now().toISOString())
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM site_sightings WHERE site_id = ? AND kind = ? AND key = ?').get(site, kind, key)!.n)
  }

  private after(days: number): string {
    return new Date(this.now().getTime() + days * DAY_MS).toISOString()
  }

  private freeName(path: string): string {
    const base = basename(path.replaceAll('\\', '/')).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'site'
    const stem = SITE_NAME.test(base) && base !== 'machine' ? base : `site-${base}`.slice(0, 36)
    return this.uniqueName(stem)
  }

  private uniqueName(stem: string): string {
    for (let n = 1; ; n++) {
      const name = n === 1 ? stem : `${stem}-${n}`
      if (this.db.prepare('SELECT 1 FROM sites WHERE name = ?').get(name) === undefined) return name
    }
  }
}

function toSite(row: Record<string, unknown>): SiteRow {
  return {
    siteId: String(row.site_id),
    name: String(row.name),
    kind: String(row.kind) as SiteRow['kind'],
    path: row.path === null ? null : String(row.path),
    adopted: Number(row.adopted) === 1,
    manifestHash: row.manifest_hash === null ? null : String(row.manifest_hash),
    probedAt: row.probed_at === null ? null : String(row.probed_at),
    installId: row.install_id == null ? null : String(row.install_id),
    machineId: row.machine_id == null ? null : String(row.machine_id),
    platform: row.platform == null ? null : String(row.platform),
    access: row.access == null ? null : String(row.access) as 'read' | 'write',
  }
}

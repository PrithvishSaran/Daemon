import type { DatabaseSync } from 'node:sqlite'
import { type ConsoleMachines, SITE_NAME } from '@daemon/contract'
import { LINK_VERSION } from '@daemon/link'
import type { Deployment } from '../brain/deployment.ts'
import type { Sites } from '../sites/sites.ts'
import type { LinkHub, Offline } from './hub.ts'
import type { Pairings } from './pairing.ts'

/** The worker account's one-time install, per platform, from the daemon folder. */
export const INSTALL_HANDS = 'Windows: hands-daemon\\scripts\\install-hands.ps1 -Apply; Linux: sudo sh hands-daemon/scripts/install-hands.sh --apply'

/**
 * The owner's chat surface for machines: `/site pair [as <name>]`, `/site rename <old> <new>`,
 * `/site revoke <name>`, the machine lines of `/sites`, and `/brain`. Everything here is code over kernel records.
 */
export class Machines {
  private readonly db: DatabaseSync
  private readonly sites: Sites
  private readonly hub: LinkHub | null
  private readonly pairings: Pairings
  private readonly deployment: () => Deployment
  private readonly now: () => Date
  /** The brain's link address as machines reach it (install.yaml `brain.address`), when known. */
  private readonly address: string | null

  constructor(deps: { db: DatabaseSync, sites: Sites, hub: LinkHub | null, pairings: Pairings, deployment: () => Deployment, now: () => Date, address?: string | null }) {
    this.db = deps.db
    this.sites = deps.sites
    this.hub = deps.hub
    this.pairings = deps.pairings
    this.deployment = deps.deployment
    this.now = deps.now
    this.address = deps.address ?? null
  }

  /**
   * A pairing code and the commands to type on the machine. Without a name the machine names itself
   * (its hostname) when it joins, so the person at it needs nothing but the command.
   */
  pair(name: string | null, threadId: string | null): { code: string, minutes: number, name: string | null, windows: string, linux: string } | { refused: string } {
    if (this.hub === null) return { refused: 'this daemon accepts no other computers yet: its install.yaml has no brain.link listener, and other computers also need an address that reaches it (on a PC, a tunnel or a forwarded port)' }
    const made = this.pairings.create(name, threadId)
    if ('refused' in made) return made
    const tail = `join ${this.address ?? '<this brain\'s link address>'} --code ${made.code}`
    return { code: made.code, minutes: made.minutes, name, windows: `node site-link\\src\\cli.ts ${tail}`, linux: `node site-link/src/cli.ts ${tail}` }
  }

  /** `/site pair [as NAME]`, `/site rename OLD NEW` and `/site revoke NAME`; null when the arguments are none of these. */
  command(args: string, threadId: string): string | null {
    const pair = /^pair(?:\s+as\s+(\S+))?$/.exec(args)
    if (pair) {
      const made = this.pair(pair[1] ?? null, threadId)
      if ('refused' in made) return `Not paired: ${made.refused}.`
      return [
        `On ${made.name ?? 'the computer'}, in its daemon folder, run (the code works once, for ${made.minutes} minutes):`,
        `- Windows: ${made.windows}`,
        `- Linux: ${made.linux}`,
        made.name === null ? 'It joins under its own computer name; /site rename OLD NEW changes it.' : `It joins as ${made.name}.`,
        `First time on that computer: an administrator installs daemon's worker account once (${INSTALL_HANDS}).`,
      ].join('\n')
    }
    const rename = /^rename\s+(\S+)\s+(\S+)$/.exec(args)
    if (rename) {
      const [, from, to] = rename as unknown as [string, string, string]
      const site = this.sites.byName(from)
      if (site === null || site.kind !== 'machine' || this.sites.isLocal(site)) return `No machine ${from}. /sites lists them.`
      if (!SITE_NAME.test(to)) return `"${to}" is not a machine name (lower-case letters, digits, dashes).`
      if (this.sites.byName(to) !== null) return `${to} is already taken.`
      this.sites.rename(site, to)
      return `Renamed ${from} to ${to}. Its folders are now ${to}:<folder>.`
    }
    const revoke = /^revoke\s+([a-z0-9][a-z0-9-]{0,39})$/.exec(args)
    if (revoke) {
      const site = this.sites.byName(revoke[1]!)
      if (site === null || site.kind !== 'machine' || this.sites.isLocal(site)) return `No machine ${revoke[1]}. /sites lists them.`
      const keys = this.hub?.revoke(site, 'revoked by the owner') ?? 0
      return `Revoked ${site.name} (${keys} key${keys === 1 ? '' : 's'}). Its link is closed; it must pair again.`
    }
    return null
  }

  /** The machine lines of `/sites`: this one, then each other machine, linked or offline since when. */
  list(): string {
    const rows = this.db.prepare("SELECT site_id FROM sites WHERE kind = 'machine' AND retired_at IS NULL ORDER BY name").all()
    if (rows.length <= 1 && this.hub === null) return ''
    const lines = rows.map((r) => {
      const site = this.sites.byId(String(r.site_id))!
      if (this.sites.isLocal(site)) return `- ${site.name}: this machine (the brain, epoch ${this.deployment().epoch})`
      const hello = this.hub?.helloOf(site.siteId) ?? null
      if (hello !== null) {
        const folders = hello.folders.map(f => `${site.name}:${f.name} (${f.path}, ${f.access === 'write' ? 'direct or copy' : 'copy only'})`)
        return `- ${site.name}: linked; link v${hello.contract}, audit ${hello.audit.ok ? 'ok' : `failing (${hello.audit.detail})`}, ${folders.length === 0 ? '0 folders offered' : `folders: ${folders.join(', ')}`}`
      }
      const keys = Number(this.db.prepare('SELECT COUNT(*) AS n FROM site_keys WHERE site_id = ? AND revoked_at IS NULL').get(site.siteId)!.n)
      if (keys === 0) return `- ${site.name}: not paired (/site pair as ${site.name})`
      const off = this.hub?.offlineOf(site.siteId) ?? null
      const refused = this.db.prepare("SELECT reason FROM site_links WHERE site_id = ? ORDER BY opened_at DESC LIMIT 1").get(site.siteId)
      return `- ${site.name}: ${offlineText(off, this.now())}${String(refused?.reason ?? '').includes('version') ? ' (update the site)' : ''}`
    })
    return ['Machines:', ...lines].join('\n')
  }

  /** Each machine for the app: how it is linked and the folders it offers (what `/sites` says, as data). */
  view(): ConsoleMachines['machines'] {
    const rows = this.db.prepare("SELECT site_id FROM sites WHERE kind = 'machine' AND retired_at IS NULL ORDER BY name").all()
    return rows.map((r) => {
      const site = this.sites.byId(String(r.site_id))!
      if (this.sites.isLocal(site)) return { name: site.name, local: true, platform: process.platform, linked: true, state: 'this machine', audit: null, folders: [] }
      const hello = this.hub?.helloOf(site.siteId) ?? null
      if (hello !== null) {
        return { name: site.name, local: false, platform: hello.platform, linked: true, state: 'linked', audit: hello.audit.ok ? null : hello.audit.detail, folders: hello.folders }
      }
      const keys = Number(this.db.prepare('SELECT COUNT(*) AS n FROM site_keys WHERE site_id = ? AND revoked_at IS NULL').get(site.siteId)!.n)
      const state = keys === 0 ? 'not paired' : offlineText(this.hub?.offlineOf(site.siteId) ?? null, this.now())
      return { name: site.name, local: false, platform: site.platform, linked: false, state, audit: null, folders: [] }
    })
  }

  /**
   * One digest line for a machine that stays away `link.tellAfterHours` with work waiting, once per
   * offline period. Nothing else is sent about waiting.
   */
  tick(now: Date, tellAfterHours: number, waiting: (siteId: string, name: string) => { tickets: number, watches: number }, digest: (text: string, key: string) => void): void {
    if (this.hub === null) return
    for (const r of this.db.prepare("SELECT site_id FROM sites WHERE kind = 'machine' AND retired_at IS NULL").all()) {
      const site = this.sites.byId(String(r.site_id))!
      if (this.sites.isLocal(site)) continue
      const off = this.hub.offlineOf(site.siteId)
      if (off === null || off.reason === 'never' || now.getTime() - Date.parse(off.since) < tellAfterHours * 3_600_000) continue
      const { tickets, watches } = waiting(site.siteId, site.name)
      if (tickets + watches === 0) continue
      const days = Math.floor((now.getTime() - Date.parse(off.since)) / 86_400_000)
      const span = days >= 1 ? `${days} day${days === 1 ? '' : 's'}` : `${tellAfterHours} hours`
      const parts = [tickets > 0 ? `${tickets} Ticket${tickets === 1 ? '' : 's'}` : null, watches > 0 ? `${watches} watch${watches === 1 ? '' : 'es'}` : null].filter(Boolean).join(' and ')
      digest(`${site.name} has been offline for ${span}: ${parts} ${tickets + watches === 1 ? 'is' : 'are'} waiting.`, `site-away:${site.siteId}:${off.since}`)
    }
  }

  /** `/brain`: the role, deployment and epoch. */
  status(): string {
    const d = this.deployment()
    return [
      `This install is the brain of deployment ${d.deploymentId.slice(0, 8)}, epoch ${d.epoch}, time zone ${d.timeZone}.`,
      this.hub === null ? 'It accepts no sites (no brain.link in install.yaml).' : `It accepts sites over link version ${LINK_VERSION}.`,
    ].join('\n')
  }
}

/** "offline since 23:10 (asleep)", in the brain's local time. */
export function offlineText(off: Offline | null, now: Date): string {
  if (off === null) return 'linked'
  if (off.reason === 'never') return 'paired, never linked yet'
  const since = new Date(off.since)
  const sameDay = since.toDateString() === now.toDateString()
  const at = sameDay ? since.toTimeString().slice(0, 5) : `${since.toISOString().slice(0, 10)} ${since.toTimeString().slice(0, 5)}`
  const why = off.reason === 'sleeping' ? ' (asleep)' : off.reason === 'stopping' ? ' (stopped)' : off.reason === 'refused' ? ' (refused)' : ''
  return `offline since ${at}${why}`
}

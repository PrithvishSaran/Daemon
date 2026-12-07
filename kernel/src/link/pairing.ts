import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { SITE_NAME, toSiteName } from '@daemon/contract'
import { fingerprint, isSitePublicKey } from '@daemon/link'
import { pairingCode, uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { Sites } from '../sites/sites.ts'

/**
 * Pairing a site: the owner asks the brain for a code (`/site pair as laptop`) and types
 * it on the site (`daemon site join`). A code is 8 characters from a cryptographic source, lives
 * `link.pairMinutes`, is used once and dies after `link.pairAttempts` wrong tries. Only its hash is
 * stored. Enrolment binds exactly the key that was presented to the machine with that install id.
 * A code made without a name (`/site pair`) lets the machine name itself: its hostname, made unique.
 */

export interface EnrolInput {
  readonly code: string
  readonly publicKey: string
  readonly installId: string
  readonly platform: string
  /** The name the machine suggests for itself (its hostname); used only when the code has none. */
  readonly name?: string
}

export type EnrolResult =
  | { readonly ok: true, readonly site: string, readonly siteId: string, readonly fingerprint: string, readonly threadId: string | null }
  | { readonly ok: false, readonly reason: string }

/** Requests per source address in a sliding minute, before any code is looked at. */
const SOURCE_PER_MINUTE = 10

export class Pairings {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly sites: Sites
  private readonly now: () => Date
  private readonly limits: () => { minutes: number, attempts: number }
  private readonly bySource = new Map<string, number[]>()

  constructor(deps: { db: DatabaseSync, ledger: Ledger, sites: Sites, now: () => Date, limits: () => { minutes: number, attempts: number } }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.sites = deps.sites
    this.now = deps.now
    this.limits = deps.limits
  }

  /**
   * `/site pair as <name>`: a new code; an older open code for the same name is withdrawn. With no
   * name (`/site pair`) the machine that uses the code names itself (stored as '').
   */
  create(name: string | null, threadId: string | null): { code: string, minutes: number } | { refused: string } {
    if (name !== null) {
      if (!SITE_NAME.test(name)) return { refused: `"${name}" is not a site name (lower-case letters, digits, dashes)` }
      const taken = this.sites.byName(name)
      if (taken !== null && (taken.kind !== 'machine' || this.sites.isLocal(taken))) return { refused: `${name} is already the name of ${taken.kind === 'machine' ? 'this machine' : 'a folder site'}` }
    }
    const at = this.now()
    const { minutes } = this.limits()
    if (name !== null) this.db.prepare('UPDATE site_pairings SET expires_at = ? WHERE name = ? AND used_at IS NULL AND expires_at > ?').run(at.toISOString(), name, at.toISOString())
    const code = pairingCode()
    this.db.prepare('INSERT INTO site_pairings (pairing_id, name, code_hash, thread_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuidv7(at.getTime()), name ?? '', hashCode(code), threadId, at.toISOString(), new Date(at.getTime() + minutes * 60_000).toISOString())
    this.ledger.append({ kind: 'site.pair-code', actor: 'owner', subject: name ?? '(machine names itself)', data: { minutes } })
    return { code, minutes }
  }

  /** `POST /link/enrol`. Every refusal looks the same to the caller except the rate limit. */
  enrol(input: EnrolInput, source: string): EnrolResult {
    const at = this.now()
    if (!this.allow(source, at.getTime())) return { ok: false, reason: 'too many attempts; wait a minute' }
    if (!isSitePublicKey(input.publicKey) || typeof input.installId !== 'string' || !/^[0-9a-zA-Z-]{8,80}$/.test(input.installId)) return { ok: false, reason: 'bad request' }
    const open = this.db.prepare('SELECT * FROM site_pairings WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at').all(at.toISOString())
    const row = open.find(r => String(r.code_hash) === hashCode(normalise(input.code)))
    if (row === undefined) {
      // A miss counts against every open code: someone is guessing.
      for (const r of open) {
        const attempts = Number(r.attempts) + 1
        this.db.prepare('UPDATE site_pairings SET attempts = ?, expires_at = CASE WHEN ? >= ? THEN ? ELSE expires_at END WHERE pairing_id = ?')
          .run(attempts, attempts, this.limits().attempts, at.toISOString(), String(r.pairing_id))
      }
      this.ledger.append({ kind: 'site.enrol-refused', actor: 'link', data: { reason: 'code' } })
      return { ok: false, reason: 'the code is wrong, used or expired' }
    }
    if (this.db.prepare('SELECT 1 FROM site_keys WHERE public_key = ?').get(input.publicKey) !== undefined) return { ok: false, reason: 'this key is already enrolled' }
    const platform = input.platform === 'win32' || input.platform === 'linux' ? input.platform : null
    let site
    try {
      site = this.sites.remoteMachine(input.installId, String(row.name) || this.chosenName(input.installId, input.name ?? '', platform), platform)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    const print = fingerprint(input.publicKey)
    this.db.prepare('UPDATE site_pairings SET used_at = ?, site_id = ? WHERE pairing_id = ?').run(at.toISOString(), site.siteId, String(row.pairing_id))
    this.db.prepare('INSERT INTO site_keys (key_id, site_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(uuidv7(at.getTime()), site.siteId, input.publicKey, print, at.toISOString())
    this.ledger.append({ kind: 'site.joined', actor: 'link', subject: site.siteId, data: { name: site.name, fingerprint: print, installId: input.installId } })
    return { ok: true, site: site.name, siteId: site.siteId, fingerprint: print, threadId: row.thread_id === null ? null : String(row.thread_id) }
  }

  /**
   * The name for a machine that names itself: the one it already has here (pairing again), else its
   * hostname, else one for its platform; `-2`, `-3`… when another machine has that name.
   */
  private chosenName(installId: string, suggested: string, platform: string | null): string {
    const known = this.db.prepare("SELECT name FROM sites WHERE kind = 'machine' AND install_id = ?").get(installId)
    if (known !== undefined) return String(known.name)
    const base = toSiteName(suggested) ?? (platform === 'linux' ? 'linux-pc' : 'windows-pc')
    for (let n = 1; n < 100; n++) {
      const name = n === 1 ? base : `${base.slice(0, 36)}-${n}`
      if (this.sites.byName(name) === null) return name
    }
    throw new Error(`too many machines are named ${base}`)
  }

  private allow(source: string, now: number): boolean {
    const recent = (this.bySource.get(source) ?? []).filter(t => now - t < 60_000)
    recent.push(now)
    this.bySource.set(source, recent)
    return recent.length <= SOURCE_PER_MINUTE
  }
}

function normalise(code: unknown): string {
  return typeof code === 'string' ? code.trim().toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2') : ''
}

function hashCode(code: string): string {
  return createHash('sha256').update(`daemon-site-pair:${code}`).digest('hex')
}

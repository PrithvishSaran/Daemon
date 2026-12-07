import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { type DaemonPaths, type GatewayAdapter, PLATFORMS, type PlatformChange, type PlatformId, type PlatformsView, platformSpec } from '@daemon/contract'
import { Document, isMap, parseDocument } from 'yaml'
import { ZodError } from 'zod'
import { readCredential, writeCredentials } from '../credentials.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import { changes } from '../policy/changes.ts'
import { type GatewayConfig, buildAdapters, gatewayConfigPath, parseGatewayConfig } from './config.ts'

/**
 * Chat platforms changed while daemon runs, by the owner from the panel or from chat. One change
 * names one platform: secrets go to the dsh credential store (under dsh's own writer lock), plain
 * settings and `enabled` to `gateway.yaml` (comments kept), then that platform's adapter restarts.
 *
 * From chat the owner's Desk only proposes: the owner gets every changed value with Apply / Discard
 * buttons and nothing changes until they press Apply. A proposal's secrets stay in this process's
 * memory, never in os.db or the ledger, so a proposal does not survive a kernel restart (or an hour).
 */

export class PlatformChangeRefused extends Error {}

export interface ProposedPlatformChange {
  readonly changeId: string
  readonly threadId: string
  readonly envelopeId: string
  readonly text: string
  readonly buttons: Array<{ id: string, label: string }>
}

interface Plan {
  readonly yaml: string
  readonly after: GatewayConfig
  /** Credential ref → new value. */
  readonly secrets: Record<string, string>
  /** Changed values for the owner; secrets only by length and last characters. */
  readonly lines: string[]
  /** The same without anything derived from a secret, for the ledger. */
  readonly paths: string[]
}

const PENDING_MS = 3_600_000

export class Platforms {
  private readonly deps: {
    readonly db: DatabaseSync
    readonly ledger: Ledger
    readonly paths: DaemonPaths
    readonly now: () => Date
    readonly states: () => ReadonlyArray<{ platform: string, state: string }>
    readonly replace: (platform: string, adapter: GatewayAdapter | null) => Promise<void>
    readonly build: (config: GatewayConfig, platform: PlatformId) => GatewayAdapter | null
  }

  private readonly pending = new Map<string, { change: PlatformChange, summary: string, expiresAt: number }>()
  private readonly decided = new Set<string>()
  private queue: Promise<unknown> = Promise.resolve()
  /** The Discord server list whose untrusted servers were all offered to the owner. */
  private offeredFor = ''

  constructor(deps: Omit<Platforms['deps'], 'build'> & { build?: Platforms['deps']['build'] }) {
    this.deps = { ...deps, build: deps.build ?? ((config, platform) => buildAdapters(config, deps.paths).find(a => a.platform === platform) ?? null) }
  }

  /** Every platform as `gateway.yaml` and the credential store have it; secrets only as set or not. */
  view(): PlatformsView {
    const config = this.config()
    const states = new Map(this.deps.states().map(s => [s.platform, s.state]))
    return {
      credentialsFile: config.credentialsFile,
      platforms: PLATFORMS.map((spec) => {
        const section = config[spec.id] as Record<string, unknown> & { enabled: boolean }
        return {
          id: spec.id,
          label: spec.label,
          enabled: section.enabled,
          state: section.enabled ? states.get(spec.id) ?? 'not started' : 'off',
          // Before email has an address its hosts are the schema's example.com placeholders: shown empty, then derived from the address.
          settings: Object.fromEntries(spec.fields.map(f => [f.path.join('.'), spec.id === 'email' && !config.email.address && f.path.length > 1 ? null : valueAt(section, f.path)])),
          secrets: spec.secrets.map((s) => {
            const ref = String(section[s.key] ?? s.ref)
            return { key: s.key, ref, label: s.label, set: readCredential(config.credentialsFile, ref) !== undefined, ...s.shape ? { hint: s.shape.hint } : {} }
          }),
          fields: spec.fields.map(f => ({ path: [...f.path], label: f.label, type: f.type })),
          steps: [...spec.steps],
          ...spec.id === 'discord' ? { servers: this.discordServers(config) } : {},
          accounts: this.accounts(spec.id),
        }
      }),
    }
  }

  /** The servers the Discord bot is in (its adapter records them), each with whether the owner trusts it. */
  private discordServers(config: GatewayConfig): Array<{ id: string, name: string, trusted: boolean }> {
    return Object.entries(seenServers(this.deps.db)).map(([id, name]) => ({ id, name, trusted: config.discord.servers.includes(id) }))
  }

  /** People seen on a platform (no bots, nobody blocked), the owner's accounts first, then newest. */
  private accounts(platform: string): NonNullable<PlatformsView['platforms'][number]['accounts']> {
    return this.deps.db.prepare(`
      SELECT a.account_id, a.display_name, p.class, (SELECT MAX(received_at) FROM envelopes e WHERE e.account_id = a.account_id) AS last_at,
        (SELECT text FROM envelopes e WHERE e.account_id = a.account_id ORDER BY received_at DESC LIMIT 1) AS last_text
      FROM accounts a LEFT JOIN persons p ON p.person_id = a.person_id
      WHERE a.platform = ? AND a.is_bot = 0 AND (p.class IS NULL OR p.class != 'blocked')
      ORDER BY (p.class = 'owner') DESC, last_at DESC LIMIT 8
    `).all(platform).map(r => ({
      accountId: String(r.account_id),
      name: r.display_name === null ? null : String(r.display_name),
      owner: r.class === 'owner',
      lastSeenAt: r.last_at === null ? null : String(r.last_at),
      lastText: r.last_text === null ? null : String(r.last_text).slice(0, 80),
    }))
  }

  /**
   * One card per Discord server the bot is in that the owner does not trust yet (anyone allowed to
   * invite the bot can add it to a server). Each server is offered once ever; a server the owner
   * left untrusted stays ignored until they list it. Re-read only when the bot's server list changes.
   */
  serverOffers(): Array<{ key: string, text: string, buttons: Array<{ id: string, label: string }> }> {
    const raw = String(this.deps.db.prepare("SELECT value FROM kernel_state WHERE key = 'adapter:discord:guilds'").get()?.value ?? '')
    if (raw === '' || raw === this.offeredFor) return []
    const trusted = this.config().discord.servers
    return Object.entries(seenServers(this.deps.db)).filter(([id]) => !trusted.includes(id)).map(([id, name]) => ({
      key: `discord-server:${id}`,
      text: `The Discord bot is in the server "${name}", which you have not trusted yet, so daemon ignores everything there. Trust it? Then you, and people you approved, can @mention daemon there; everyone else stays ignored.`,
      buttons: [{ id: `ds:${id}:trust`, label: 'Trust this server' }, { id: `ds:${id}:ignore`, label: 'Keep ignoring it' }],
    }))
  }

  /** Marks the current server list as offered (all cards reached the owner's chat). */
  serversOffered(): void {
    this.offeredFor = String(this.deps.db.prepare("SELECT value FROM kernel_state WHERE key = 'adapter:discord:guilds'").get()?.value ?? '')
  }

  /** A Trust / Keep ignoring press on a server card: the owner's own change to `discord.servers`. */
  private pressServer(guildId: string, action: 'trust' | 'ignore', senderClass: string, actor: string): { changeId: string, done: Promise<string> } | 'ignored' {
    if (senderClass !== 'owner') {
      this.deps.ledger.append({ kind: 'platform.change-refused', actor, subject: `discord-server:${guildId}`, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    const changeId = `ds-${guildId}`
    const name = seenServers(this.deps.db)[guildId] ?? guildId
    if (action === 'ignore') {
      this.deps.ledger.append({ kind: 'platform.server-ignored', actor, subject: guildId })
      return { changeId, done: Promise.resolve(`daemon keeps ignoring "${name}". To trust it later: Settings > Daemon > Discord, or ask me.`) }
    }
    const servers = this.config().discord.servers
    if (servers.includes(guildId)) return { changeId, done: Promise.resolve(`"${name}" is already trusted.`) }
    const done = this.apply({ platform: 'discord', settings: { servers: [...servers, guildId] } }, actor)
      .then(() => `Trusted "${name}": @mention daemon there.`, (error: unknown) => `Not changed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400))
    return { changeId, done }
  }

  /** The owner's own change (the panel): applied at once. Returns one line for the owner. */
  apply(change: PlatformChange, actor: string): Promise<string> {
    const run = this.queue.then(() => this.applyNow(change, actor))
    this.queue = run.catch(() => undefined)
    return run
  }

  /** A change from the owner's Desk, checked now and held for the owner's Apply. */
  propose(input: { triggerId: string, change: PlatformChange, summary: string }): ProposedPlatformChange {
    const trigger = this.deps.db.prepare('SELECT thread_id, envelope_id, sender_class FROM triggers WHERE trigger_id = ?').get(input.triggerId)
    if (!trigger || trigger.sender_class !== 'owner') throw new PlatformChangeRefused('only the owner can change chat platforms')
    const plan = this.plan(input.change)
    const now = this.deps.now().getTime()
    for (const [id, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(id)
    const changeId = uuidv7(now).replaceAll('-', '').slice(-12)
    this.pending.set(changeId, { change: input.change, summary: input.summary, expiresAt: now + PENDING_MS })
    this.deps.ledger.append({ kind: 'platform.change-proposed', actor: 'desk', subject: changeId, data: { platform: input.change.platform, paths: plan.paths } })
    return {
      changeId,
      threadId: String(trigger.thread_id),
      envelopeId: String(trigger.envelope_id),
      text: [`Chat platform change: ${input.summary}`, ...plan.lines.map(l => `- ${l}`), 'Apply it? (This offer lasts an hour, or until daemon restarts.)'].join('\n'),
      buttons: [{ id: `g:${changeId}:apply`, label: 'Apply' }, { id: `g:${changeId}:discard`, label: 'Discard' }],
    }
  }

  /** An Apply or Discard press: only the owner decides, once. Null when the press is not about a platform change. */
  press(buttonArgs: string, senderClass: string, actor: string): { changeId: string, done: Promise<string> } | 'ignored' | null {
    const server = /^ds:(\d{5,25}):(trust|ignore)$/.exec(buttonArgs)
    if (server) return this.pressServer(server[1]!, server[2] as 'trust' | 'ignore', senderClass, actor)
    const m = /^g:([0-9a-f]{12}):(apply|discard)$/.exec(buttonArgs)
    if (!m) return null
    const [, changeId, action] = m as unknown as [string, string, 'apply' | 'discard']
    if (senderClass !== 'owner') {
      this.deps.ledger.append({ kind: 'platform.change-refused', actor, subject: changeId, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    if (this.decided.has(changeId)) return 'ignored'
    const held = this.pending.get(changeId)
    this.pending.delete(changeId)
    this.decided.add(changeId)
    if (!held || held.expiresAt <= this.deps.now().getTime()) {
      return { changeId, done: Promise.resolve('That change is no longer waiting (an hour passed or daemon restarted); ask again.') }
    }
    if (action === 'discard') {
      this.deps.ledger.append({ kind: 'platform.change-discarded', actor, subject: changeId })
      return { changeId, done: Promise.resolve('Discarded; the chat platforms are unchanged.') }
    }
    const done = this.apply(held.change, actor).then(text => `Applied: ${text}`, (error: unknown) => `Not applied: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400))
    return { changeId, done }
  }

  private async applyNow(change: PlatformChange, actor: string): Promise<string> {
    const plan = this.plan(change)
    const prints = Object.values(plan.secrets).map(value => createHash('sha256').update(value).digest('hex').slice(0, 16))
    for (const print of prints) this.refuseReplacedBrainToken(change.platform, print)
    if (Object.keys(plan.secrets).length > 0) await writeCredentials(plan.after.credentialsFile, plan.secrets)
    for (const print of prints) this.recordToken(change.platform, print)
    await writeFileAtomic(gatewayConfigPath(this.deps.paths), plan.yaml, { mode: 0o644 })
    const label = platformSpec(change.platform)!.label
    const on = plan.after[change.platform].enabled
    this.deps.ledger.append({ kind: 'platform.changed', actor, subject: change.platform, data: { paths: plan.paths, enabled: on } })
    await this.deps.replace(change.platform, on ? this.deps.build(plan.after, change.platform) : null)
    return on ? `${label} is saved and reconnecting now.` : `${label} is saved and off.`
  }

  /**
   * After a takeover, a token an earlier epoch connected ran on the brain this one replaced, which may
   * still be running: it is refused until it is new.
   */
  private refuseReplacedBrainToken(platform: string, print: string): void {
    const d = this.deps.db.prepare('SELECT epoch, imported_from FROM deployment WHERE one = 1').get()
    if (d === undefined || !String(d.imported_from ?? '').endsWith('takeover')) return
    const old = this.deps.db.prepare('SELECT 1 FROM platform_tokens WHERE platform = ? AND fingerprint = ? AND epoch < ?').get(platform, print, Number(d.epoch))
    if (old !== undefined) throw new PlatformChangeRefused('this token ran on the brain you replaced; revoke it at the platform and enter the new one')
  }

  private recordToken(platform: string, print: string): void {
    const epoch = Number(this.deps.db.prepare('SELECT epoch FROM deployment WHERE one = 1').get()?.epoch ?? 1)
    this.deps.db.prepare('INSERT OR IGNORE INTO platform_tokens (platform, fingerprint, epoch, first_at) VALUES (?, ?, ?, ?)').run(platform, print, epoch, this.deps.now().toISOString())
  }

  /** Checks a change against `gateway.yaml` as it is now; throws `PlatformChangeRefused` with a reason the owner can act on. */
  private plan(change: PlatformChange): Plan {
    const spec = platformSpec(change.platform)!
    const file = gatewayConfigPath(this.deps.paths)
    const doc = existsSync(file) ? parseDocument(readFileSync(file, 'utf8')) : new Document({})
    if (doc.errors.length > 0) throw new PlatformChangeRefused('gateway.yaml is not valid YAML; fix the file first')
    if (doc.contents === null || !isMap(doc.contents)) doc.contents = doc.createNode({}) as typeof doc.contents
    const before = this.config()

    const fieldRoots = new Set(spec.fields.map(f => f.path[0]!))
    for (const [key, value] of Object.entries(change.settings ?? {})) {
      if (!fieldRoots.has(key)) throw new PlatformChangeRefused(`${spec.label} has no setting "${key}"; it has ${[...fieldRoots].join(', ') || 'none'}`)
      setLeaves(doc, [spec.id, key], value)
    }
    // An address alone is enough for email: the hosts follow its domain unless set.
    if (spec.id === 'email' && typeof change.settings?.address === 'string' && change.settings.address.includes('@')) {
      const domain = change.settings.address.slice(change.settings.address.indexOf('@') + 1)
      for (const side of ['imap', 'smtp'] as const) {
        if (doc.getIn(['email', side, 'host']) === undefined) doc.setIn(['email', side, 'host'], `${side}.${domain}`)
      }
    }

    const secrets: Record<string, string> = {}
    const secretLines: string[] = []
    for (const [key, raw] of Object.entries(change.secrets ?? {})) {
      const s = spec.secrets.find(x => x.key === key)
      if (!s) throw new PlatformChangeRefused(`${spec.label} has no secret "${key}"; it has ${spec.secrets.map(x => x.key).join(', ')}`)
      const value = raw.trim()
      if (value === '') throw new PlatformChangeRefused(`the ${s.label} is empty`)
      if (s.shape && !new RegExp(s.shape.pattern).test(value)) throw new PlatformChangeRefused(`that is not a ${s.label} (it ${s.shape.hint})`)
      const ref = String((before[spec.id] as Record<string, unknown>)[key] ?? s.ref)
      secrets[ref] = value
      doc.setIn([spec.id, key], ref)
      secretLines.push(`${ref}: new value (${value.length} characters${value.length >= 16 ? `, ends …${value.slice(-4)}` : ''})`)
    }
    if (change.enabled !== undefined) doc.setIn([spec.id, 'enabled'], change.enabled)

    let after: GatewayConfig
    try {
      after = parseGatewayConfig(doc.toJS() ?? {})
    } catch (error) {
      const issues = error instanceof ZodError ? error.issues.slice(0, 3).map(i => `${i.path.join('.')}: ${i.message}`).join('; ') : String(error)
      throw new PlatformChangeRefused(`gateway.yaml would not be valid: ${issues}`)
    }
    const section = after[spec.id] as Record<string, unknown> & { enabled: boolean }
    if (section.enabled) {
      const missing = spec.secrets.filter((s) => {
        const ref = String(section[s.key] ?? s.ref)
        return secrets[ref] === undefined && readCredential(after.credentialsFile, ref) === undefined
      })
      if (missing.length > 0) throw new PlatformChangeRefused(`${spec.label} needs its ${missing.map(s => s.label).join(' and ')} before it can be on`)
      if (spec.id === 'email' && !after.email.address) throw new PlatformChangeRefused('Email needs an address before it can be on')
    }
    const settingLines = changes(before[spec.id], after[spec.id]).map(d => `${spec.id}.${d.path}: ${show(d.from)} → ${show(d.to)}`)
    if (settingLines.length === 0 && secretLines.length === 0) throw new PlatformChangeRefused(`that changes nothing; ${spec.label} already has those values`)
    return {
      yaml: doc.toString(),
      after,
      secrets,
      lines: [...settingLines, ...secretLines],
      paths: [...changes(before[spec.id], after[spec.id]).map(d => `${spec.id}.${d.path}`), ...Object.keys(secrets)],
    }
  }

  private config(): GatewayConfig {
    const file = gatewayConfigPath(this.deps.paths)
    return parseGatewayConfig(existsSync(file) ? parseDocument(readFileSync(file, 'utf8')).toJS() ?? {} : {})
  }
}

/** The Discord servers the bot is in, as its adapter recorded them: `{ id: name }`. */
function seenServers(db: DatabaseSync): Record<string, string> {
  try {
    return JSON.parse(String(db.prepare("SELECT value FROM kernel_state WHERE key = 'adapter:discord:guilds'").get()?.value ?? '{}')) as Record<string, string>
  } catch {
    return {}
  }
}

/** Sets each leaf of a nested object, so `{imap: {host}}` keeps `imap.port`; arrays and scalars are set whole. */
function setLeaves(doc: Document, path: string[], value: unknown): void {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) setLeaves(doc, [...path, k], v)
    return
  }
  doc.setIn(path, value)
}

function valueAt(section: Record<string, unknown>, path: readonly string[]): unknown {
  return path.reduce<unknown>((v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), section)
}

function show(value: unknown): string {
  return value === undefined ? '(unset)' : JSON.stringify(value)
}

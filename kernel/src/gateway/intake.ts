import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { type InboundEvent, InboundEventSchema, clampInbound } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import { within } from '../tickets/attach.ts'
import type { Identity } from './identity.ts'

export type AcceptResult =
  | { readonly status: 'duplicate' }
  /** Stored, but the account is flooding: no Trigger this time (`firstThrottle` on the first one). */
  | { readonly status: 'throttled', readonly envelopeId: string, readonly accountId: string, readonly firstThrottle: boolean }
  | { readonly status: 'stored', readonly envelopeId: string, readonly triggerId: string }

/**
 * Intake: every inbound event is stored exactly once, before anything acts on it.
 * Envelope, account, Thread and Trigger are written in one transaction; the gate runs afterwards,
 * and boot replay re-runs it for any Trigger it never saw.
 */
export class Intake {
  private readonly db: DatabaseSync
  private readonly identity: Identity
  private readonly ledger: Ledger
  private readonly rawDir: string
  private readonly receivedDir: string | null
  private readonly now: () => Date

  constructor(deps: { db: DatabaseSync, identity: Identity, ledger: Ledger, rawDir: string, receivedDir?: string, now?: () => Date }) {
    this.db = deps.db
    this.identity = deps.identity
    this.ledger = deps.ledger
    this.rawDir = deps.rawDir
    this.receivedDir = deps.receivedDir ?? null
    this.now = deps.now ?? (() => new Date())
  }

  accept(input: InboundEvent, settings: { floodPerMinute: number, listedBots: readonly string[] }): AcceptResult {
    const { floodPerMinute, listedBots } = settings
    const event = InboundEventSchema.parse(clampInbound(input))
    const dedupeKey = `${event.platform}:${event.platformEventId}`
    if (this.db.prepare('SELECT 1 FROM envelopes WHERE dedupe_key = ?').get(dedupeKey)) return { status: 'duplicate' }

    const now = this.now()
    const envelopeId = uuidv7(now.getTime())
    const rawPath = this.storeRaw(event.platform, envelopeId, event.raw, now)
    const threadId = threadIdOf(event)

    return transaction(this.db, () => {
      const accountId = this.identity.observe({ platform: event.platform, ...event.account })
      this.db.prepare(`
        INSERT INTO threads (thread_id, platform, platform_chat_id, platform_thread_id, kind, title, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(threadId, event.platform, event.conversation.platformChatId, event.conversation.platformThreadId ?? null,
        event.conversation.kind, event.conversation.title ?? null, now.toISOString())
      this.db.prepare('INSERT INTO thread_participants (thread_id, account_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(threadId, accountId)
      if (event.conversation.kind !== 'dm') this.identity.markKnown(accountId)

      this.db.prepare(`
        INSERT INTO envelopes (envelope_id, dedupe_key, platform, received_at, account_id, thread_id, addressed,
          platform_message_id, reply_to_message_id, text, quoted, command_name, command_args, raw_path, webhook, files)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(envelopeId, dedupeKey, event.platform, now.toISOString(), accountId, threadId, event.addressedToAgent ? 1 : 0,
        event.platformMessageId ?? null, event.replyToPlatformMessageId ?? null, event.text, JSON.stringify(event.quoted),
        event.command?.name ?? null, event.command?.args ?? null, rawPath, event.webhook ?? null,
        event.files.length === 0 ? null : JSON.stringify(this.keptFiles(event.files)))

      const throttle = this.throttle(accountId, floodPerMinute, now)
      if (throttle !== 'none') {
        if (throttle === 'first') this.ledger.append({ kind: 'intake.throttled', actor: 'kernel', subject: accountId })
        return { status: 'throttled', envelopeId, accountId, firstThrottle: throttle === 'first' }
      }

      const triggerId = uuidv7(now.getTime())
      const senderClass = this.identity.senderClass(accountId, listedBots)
      this.db.prepare('INSERT INTO triggers (trigger_id, envelope_id, thread_id, account_id, sender_class, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(triggerId, envelopeId, threadId, accountId, senderClass, now.toISOString())
      return { status: 'stored', envelopeId, triggerId }
    })
  }

  /**
   * Over `floodPerMinute` messages in the last minute throttles the account to one Trigger a minute
   *. `first` marks the message that tips it over, for a single owner alert.
   */
  private throttle(accountId: string, floodPerMinute: number, now: Date): 'none' | 'first' | 'more' {
    const since = new Date(now.getTime() - 60_000).toISOString()
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM envelopes WHERE account_id = ? AND received_at > ?').get(accountId, since) as { n: number }
    if (n <= floodPerMinute) return 'none'
    const recentTrigger = this.db.prepare('SELECT 1 FROM triggers WHERE account_id = ? AND created_at > ?').get(accountId, since)
    if (!recentTrigger) return 'none'
    return n === floodPerMinute + 1 ? 'first' : 'more'
  }

  /** A path outside the received folder is dropped (an adapter never names another), so the Desk only sees saved files. */
  private keptFiles(files: InboundEvent['files'] & object): Array<NonNullable<InboundEvent['files']>[number]> {
    const root = this.receivedDir !== null && existsSync(this.receivedDir) ? realpathSync.native(this.receivedDir) : null
    return files.map(({ path, ...file }) => {
      if (path === undefined) return file
      const kept = root !== null && existsSync(path) && within(root, realpathSync.native(path))
      return kept ? { ...file, path } : { ...file, note: 'not saved' }
    })
  }

  private storeRaw(platform: string, envelopeId: string, raw: unknown, now: Date): string {
    const dir = join(this.rawDir, platform, now.toISOString().slice(0, 7))
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${envelopeId}.json`)
    writeFileSync(path, JSON.stringify(raw ?? null))
    return path
  }
}

/** `platform:chatId[:threadId]`. */
export function threadIdOf(event: Pick<InboundEvent, 'platform' | 'conversation'>): string {
  const base = `${event.platform}:${event.conversation.platformChatId}`
  return event.conversation.platformThreadId ? `${base}:${event.conversation.platformThreadId}` : base
}

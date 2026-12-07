import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { SenderClass } from '@daemon/contract'
import { Document, isScalar, isSeq, parse, parseDocument, type YAMLSeq } from 'yaml'
import { z } from 'zod'
import { transaction } from '../db/open-writer.ts'
import { pairingCode, personId } from '../ids.ts'
import type { Ledger } from '../ledger.ts'

/**
 * Persons and their platform accounts. An account with no Person is `unknown`; pairing
 * makes it `trusted`; the owner's accounts come from `<OS_HOME>/owner.yaml`, a file the kernel
 * reads because interactive tools cannot write through the kernel.
 */

export interface AccountRef {
  readonly platform: string
  readonly platformUserId: string
  readonly displayName?: string | undefined
  readonly isBot: boolean
}

export type PairResult =
  | { readonly ok: true, readonly accountId: string, readonly personId: string }
  | { readonly ok: false, readonly reason: 'not-owner' | 'unknown-code' | 'expired' | 'used' }

const OwnerFileSchema = z.object({
  name: z.string().min(1).default('Owner'),
  accounts: z.array(z.string().regex(/^[a-z][a-z0-9-]*:.+$/)).min(1),
}).strict()

const DAY_MS = 86_400_000

export function accountIdOf(ref: Pick<AccountRef, 'platform' | 'platformUserId'>): string {
  return `${ref.platform}:${ref.platformUserId}`
}

export class Identity {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date

  constructor(db: DatabaseSync, ledger: Ledger, now: () => Date = () => new Date()) {
    this.db = db
    this.ledger = ledger
    this.now = now
  }

  /**
   * Makes every account listed in `owner.yaml` an owner account, on one owner Person. Returns the
   * accounts it newly linked. A missing file means no owner yet.
   */
  applyOwnerFile(path: string): string[] {
    if (!existsSync(path)) return []
    const file = OwnerFileSchema.parse(parse(readFileSync(path, 'utf8')))
    return this.linkOwnerAccounts(file.accounts, 'owner-file', file.name)
  }

  /** Links accounts to the owner Person (created if there is none yet); returns those newly linked. */
  linkOwnerAccounts(accounts: readonly string[], actor: string, name = 'Owner'): string[] {
    return transaction(this.db, () => {
      const existing = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
      const ownerId = existing ? String(existing.person_id) : this.createPerson(name, 'owner')
      const linked: string[] = []
      for (const accountId of accounts) {
        const [platform, ...rest] = accountId.split(':')
        this.observe({ platform: platform!, platformUserId: rest.join(':'), isBot: false })
        const current = this.db.prepare('SELECT person_id FROM accounts WHERE account_id = ?').get(accountId)
        if (current?.person_id === ownerId) continue
        this.db.prepare('UPDATE accounts SET person_id = ? WHERE account_id = ?').run(ownerId, accountId)
        linked.push(accountId)
      }
      if (linked.length > 0) this.ledger.append({ kind: 'identity.owner', actor, subject: ownerId, data: { linked } })
      return linked
    })
  }

  /**
   * The owner says, from daemon's app, "this account is me": the account joins the owner's Person
   * and is added to `owner.yaml` (comments kept), so a move or a rebuilt database keeps it.
   */
  claimOwner(accountId: string, actor: string, ownerFile: string): string {
    const row = this.db.prepare(`
      SELECT a.is_bot, a.display_name, p.class FROM accounts a LEFT JOIN persons p ON p.person_id = a.person_id WHERE a.account_id = ?
    `).get(accountId)
    if (!row) throw new Error(`no account ${accountId} has written to daemon`)
    if (row.is_bot === 1) throw new Error('that account is a bot')
    if (row.class === 'blocked') throw new Error('that account is blocked; unblock it first')
    const name = row.display_name === null ? accountId : `${String(row.display_name)} (${accountId})`
    if (row.class === 'owner') return `${name} is already yours.`
    this.linkOwnerAccounts([accountId], actor)
    const doc = existsSync(ownerFile) ? parseDocument(readFileSync(ownerFile, 'utf8')) : new Document({ name: 'Owner', accounts: [] })
    const accounts = (doc.get('accounts') ?? doc.createNode([])) as YAMLSeq
    if (!isSeq(accounts)) throw new Error('owner.yaml has no accounts list; fix the file first')
    if (!accounts.items.some(i => String(isScalar(i) ? i.value : i) === accountId)) accounts.add(accountId)
    doc.set('accounts', accounts)
    writeFileSync(ownerFile, doc.toString())
    return `${name} is now one of your accounts: daemon answers you there as its owner.`
  }

  /** Records an account the first time it is seen; keeps its display name current. */
  observe(ref: AccountRef): string {
    const accountId = accountIdOf(ref)
    this.db.prepare(`
      INSERT INTO accounts (account_id, platform, platform_user_id, display_name, is_bot, first_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (account_id) DO UPDATE SET display_name = COALESCE(excluded.display_name, accounts.display_name)
    `).run(accountId, ref.platform, ref.platformUserId, ref.displayName ?? null, ref.isBot ? 1 : 0, this.now().toISOString())
    return accountId
  }

  /** An unpaired human seen in a group becomes `known`. */
  markKnown(accountId: string): void {
    const row = this.db.prepare('SELECT person_id, display_name, is_bot FROM accounts WHERE account_id = ?').get(accountId)
    if (!row || row.person_id !== null || row.is_bot === 1) return
    const id = this.createPerson(String(row.display_name ?? accountId), 'known')
    this.db.prepare('UPDATE accounts SET person_id = ? WHERE account_id = ?').run(id, accountId)
  }

  /**
   * Blocked beats everything; bots are never more than `bot-listed` (bots never make
   * explicit requests); then the Person's class; no Person means `unknown`.
   */
  senderClass(accountId: string, listedBots: readonly string[]): SenderClass {
    const row = this.db.prepare(`
      SELECT a.is_bot, p.class FROM accounts a LEFT JOIN persons p ON p.person_id = a.person_id WHERE a.account_id = ?
    `).get(accountId)
    if (!row) return 'unknown'
    if (row.class === 'blocked') return 'blocked'
    if (row.is_bot === 1) return listedBots.includes(accountId) ? 'bot-listed' : 'bot'
    return row.class === null ? 'unknown' : row.class as SenderClass
  }

  /**
   * Issues a pairing code, or `null` when the account already holds a live code (one message per
   * code's life) or has used up its daily allowance.
   */
  issuePairingCode(accountId: string, ttlMinutes: number, maxPerDay: number): string | null {
    const now = this.now()
    const live = this.db.prepare('SELECT 1 FROM pairing_codes WHERE account_id = ? AND used_at IS NULL AND expires_at > ?')
      .get(accountId, now.toISOString())
    if (live) return null
    const today = this.db.prepare('SELECT COUNT(*) AS n FROM pairing_codes WHERE account_id = ? AND issued_at > ?')
      .get(accountId, new Date(now.getTime() - DAY_MS).toISOString()) as { n: number }
    if (today.n >= maxPerDay) return null
    const code = pairingCode()
    this.db.prepare('INSERT INTO pairing_codes (code, account_id, issued_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(code, accountId, now.toISOString(), new Date(now.getTime() + ttlMinutes * 60_000).toISOString())
    this.ledger.append({ kind: 'identity.pairing-code', actor: 'kernel', subject: accountId })
    return code
  }

  /**
   * `/pair CODE as NAME` from an owner account. `as me` links the account to the owner's own Person
   * (a second owner account), which is only possible from an account already on that Person.
   */
  pair(code: string, approverAccountId: string, name: string): PairResult {
    return transaction(this.db, () => {
      const approver = this.db.prepare(`
        SELECT p.person_id FROM accounts a JOIN persons p ON p.person_id = a.person_id
        WHERE a.account_id = ? AND p.class = 'owner'
      `).get(approverAccountId)
      if (!approver) return { ok: false, reason: 'not-owner' }
      const row = this.db.prepare('SELECT account_id, expires_at, used_at FROM pairing_codes WHERE code = ?').get(code.toUpperCase())
      if (!row) return { ok: false, reason: 'unknown-code' }
      if (row.used_at !== null) return { ok: false, reason: 'used' }
      if (String(row.expires_at) <= this.now().toISOString()) return { ok: false, reason: 'expired' }
      const accountId = String(row.account_id)
      const person = name.toLowerCase() === 'me' ? String(approver.person_id) : this.createPerson(name, 'trusted')
      this.db.prepare('UPDATE accounts SET person_id = ? WHERE account_id = ?').run(person, accountId)
      this.db.prepare('UPDATE pairing_codes SET used_at = ? WHERE code = ?').run(this.now().toISOString(), code.toUpperCase())
      this.ledger.append({ kind: 'identity.paired', actor: approverAccountId, subject: accountId, data: { personId: person } })
      return { ok: true, accountId, personId: person }
    })
  }

  ownerPerson(): string {
    const row = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
    if (!row) throw new Error('no owner yet (owner.yaml)')
    return String(row.person_id)
  }

  /** The Person who sent a Trigger; the scope of everything a Desk may touch for it. */
  personOfTrigger(triggerId: string): string {
    const row = this.db.prepare('SELECT a.person_id FROM triggers t JOIN accounts a ON a.account_id = t.account_id WHERE t.trigger_id = ?').get(triggerId)
    if (!row || row.person_id === null) throw new Error(`trigger ${triggerId} has no Person`)
    return String(row.person_id)
  }

  /** Blocks an account: its messages are stored for audit and dropped by the gate. */
  block(accountId: string, actor: string): void {
    transaction(this.db, () => {
      const id = this.createPerson(accountId, 'blocked')
      this.db.prepare('UPDATE accounts SET person_id = ? WHERE account_id = ?').run(id, accountId)
      this.ledger.append({ kind: 'identity.blocked', actor, subject: accountId })
    })
  }

  private createPerson(displayName: string, personClass: 'owner' | 'trusted' | 'known' | 'blocked'): string {
    const id = personId()
    this.db.prepare('INSERT INTO persons (person_id, display_name, class, created_at) VALUES (?, ?, ?, ?)')
      .run(id, displayName, personClass, this.now().toISOString())
    return id
  }
}

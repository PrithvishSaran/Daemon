import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Attachment, OutboxDraft } from '@daemon/contract'
import { parse } from 'yaml'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import { textScan } from '../learner/g1.ts'
import type { Ledger } from '../ledger.ts'
import { compileRoutine } from '../routines/compile.ts'
import { compileWatch, describeTiming, summarize } from './compile.ts'

/**
 * Routines and watches proposed from chat. The Desk writes the whole file; the
 * kernel compiles it with the real compiler, refuses a dangerous command line, stores the bytes, and
 * sends the owner a summary written by code from the compiled file, the file attached, and Apply /
 * Discard. Apply writes the stored bytes (sha256 checked). A standing order exists only by the
 * owner's hand: their own edit of the file, or their Apply press on the exact bytes.
 */

export class ProposalRefused extends Error {}

export type FileKind = 'routine' | 'watch'

export interface Proposed {
  readonly proposalId: string
  readonly fileId: string
  readonly summary: string
  readonly replaces: boolean
}

export class FileProposals {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly osHome: string
  private readonly now: () => Date
  private readonly minEvery: () => number
  private readonly send: (draft: OutboxDraft, attachments: readonly Attachment[]) => { itemId: string }

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, osHome: string, now: () => Date, minEvery: () => number
    send: (draft: OutboxDraft, attachments: readonly Attachment[]) => { itemId: string }
  }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.osHome = deps.osHome
    this.now = deps.now
    this.minEvery = deps.minEvery
    this.send = deps.send
  }

  dir(kind: FileKind): string {
    return join(this.osHome, kind === 'routine' ? 'routines' : 'watches')
  }

  /** Compiles and stores the file; nothing is sent. */
  store(input: { kind: FileKind, text: string, threadId: string, origin: 'desk' | 'starter' }): Proposed {
    const text = input.text.replace(/\r\n/g, '\n').trimEnd() + '\n'
    const id = idOf(text)
    const summary = this.check(input.kind, id, text)
    const replaces = existsSync(join(this.dir(input.kind), `${id}.md`))
    const proposalId = uuidv7(this.now().getTime()).replaceAll('-', '').slice(-12)
    this.db.prepare(`INSERT INTO file_proposals (proposal_id, kind, file_id, bytes, sha256, replaces, origin, thread_id, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`)
      .run(proposalId, input.kind, id, text, sha(text), replaces ? 1 : 0, input.origin, input.threadId, this.now().toISOString())
    this.ledger.append({ kind: 'file.proposed', actor: input.origin === 'desk' ? 'desk' : 'kernel', subject: proposalId, data: { kind: input.kind, id, replaces } })
    return { proposalId, fileId: id, summary, replaces }
  }

  /** `routine_propose` / `watch_propose` from the owner's Desk: stored, then one card. */
  propose(input: { triggerId: string, kind: FileKind, text: string }): { proposalId: string } {
    const trigger = this.db.prepare('SELECT thread_id, envelope_id, sender_class FROM triggers WHERE trigger_id = ?').get(input.triggerId)
    if (!trigger || trigger.sender_class !== 'owner') throw new ProposalRefused('only the owner can add routines and watches')
    return transaction(this.db, () => {
      const p = this.store({ kind: input.kind, text: input.text, threadId: String(trigger.thread_id), origin: 'desk' })
      const path = join(this.osHome, 'proposals', `${p.proposalId}-${p.fileId}.md`)
      mkdirSync(join(this.osHome, 'proposals'), { recursive: true })
      writeFileSync(path, this.bytes(p.proposalId))
      const { itemId } = this.send({
        threadId: String(trigger.thread_id), purpose: 'result', replyToEnvelopeId: String(trigger.envelope_id), idempotencyKey: `result:${input.triggerId}`,
        text: `New ${input.kind} ${p.fileId}: ${p.summary}${p.replaces ? ' Replaces the current file.' : ''} The file is attached. Apply it?`,
        buttons: [{ id: `f:${p.proposalId}:apply`, label: 'Apply' }, { id: `f:${p.proposalId}:discard`, label: 'Discard' }],
      }, [{ path, name: `${p.fileId}.md` }])
      this.db.prepare('UPDATE file_proposals SET outbox_item_id = ? WHERE proposal_id = ?').run(itemId, p.proposalId)
      return { proposalId: p.proposalId }
    })
  }

  /**
   * The owner's own file from daemon's app, already approved there: the same compiler and danger scan as
   * a proposal, written at once (no card). Returns the code-written summary.
   */
  applyOwner(input: { kind: FileKind, text: string, actor: string }): { fileId: string, text: string } {
    const text = input.text.replace(/\r\n/g, '\n').trimEnd() + '\n'
    const id = idOf(text)
    const summary = this.check(input.kind, id, text)
    const dir = this.dir(input.kind)
    const replaces = existsSync(join(dir, `${id}.md`))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${id}.md`), text)
    this.ledger.append({ kind: 'file.applied', actor: input.actor, subject: id, data: { kind: input.kind, id, sha256: sha(text), replaces } })
    return { fileId: id, text: `${replaces ? 'Replaced' : 'Added'} ${input.kind} ${id}: ${summary}` }
  }

  /** An Apply or Discard press: the owner's only. Null when the press is not about a proposal. */
  press(buttonArgs: string, senderClass: string, actor: string): { proposalId: string, text: string } | 'ignored' | null {
    const m = /^f:([0-9a-f]{12}):(apply|discard)$/.exec(buttonArgs)
    if (!m) return null
    if (senderClass !== 'owner') {
      this.ledger.append({ kind: 'file.refused', actor, subject: m[1]!, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    const text = m[2] === 'apply' ? this.apply(m[1]!) : this.discard(m[1]!)
    return text === null ? 'ignored' : { proposalId: m[1]!, text }
  }

  /** Writes the stored bytes, if they still hash to what was proposed. */
  apply(proposalId: string): string | null {
    const row = this.db.prepare("SELECT kind, file_id, bytes, sha256 FROM file_proposals WHERE proposal_id = ? AND state = 'proposed'").get(proposalId)
    if (row === undefined) return null
    const bytes = String(row.bytes)
    if (sha(bytes) !== String(row.sha256)) return 'Not applied: the stored file changed since it was proposed.'
    const dir = this.dir(row.kind as FileKind)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${String(row.file_id)}.md`), bytes)
    this.db.prepare("UPDATE file_proposals SET state = 'applied', decided_at = ? WHERE proposal_id = ?").run(this.now().toISOString(), proposalId)
    this.ledger.append({ kind: 'file.applied', actor: 'owner-button', subject: proposalId, data: { kind: row.kind, id: row.file_id, sha256: row.sha256 } })
    return `Applied: ${String(row.kind)} ${String(row.file_id)} is on.`
  }

  discard(proposalId: string): string | null {
    const changed = this.db.prepare("UPDATE file_proposals SET state = 'discarded', decided_at = ? WHERE proposal_id = ? AND state = 'proposed'").run(this.now().toISOString(), proposalId).changes
    if (changed === 0) return null
    this.ledger.append({ kind: 'file.discarded', actor: 'owner', subject: proposalId })
    return 'Discarded; nothing was written.'
  }

  bytes(proposalId: string): string {
    return String(this.db.prepare('SELECT bytes FROM file_proposals WHERE proposal_id = ?').get(proposalId)!.bytes)
  }

  private check(kind: FileKind, id: string, text: string): string {
    return checkFile(kind, id, text, this.minEvery())
  }
}

/**
 * The real compiler, and the danger scan on a command line; returns the code-written summary. Setup's
 * "Starter services" runs the same check before it writes a file.
 */
export function checkFile(kind: FileKind, id: string, text: string, minEvery: number): string {
  try {
    if (kind === 'routine') {
      const { spec } = compileRoutine(`${id}.md`, text)
      return `Runs a ${spec.class} Ticket ${describeTiming(spec.timing)}: "${spec.title ?? spec.id}". Delivers ${spec.deliverTo.severity === 'next' ? 'at once' : 'in the digest'}${spec.approve.length > 0 ? `, pre-approving ${spec.approve.join(', ')}` : ''}.`
    }
    const { spec } = compileWatch(`${id}.md`, text, minEvery)
    if (spec.probe.kind === 'command') {
      const danger = textScan(spec.probe.run)
      if (danger !== null && danger.startsWith('danger')) throw new ProposalRefused(`the command fails the ${danger}`)
    }
    return summarize(spec)
  } catch (error) {
    if (error instanceof ProposalRefused) throw error
    throw new ProposalRefused(`the file does not compile: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`)
  }
}

function idOf(text: string): string {
  const match = /^---\n([\s\S]*?)\n---/.exec(text)
  const front = match ? parse(match[1]!) as { id?: unknown } | null : null
  const id = front?.id
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new ProposalRefused('the file needs front matter with an id (lower-case letters, digits and dashes)')
  return id
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

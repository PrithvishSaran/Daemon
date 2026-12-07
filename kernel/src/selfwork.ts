import { execFileSync } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { type OutboxDraft, resultBranch } from '@daemon/contract'
import type { Ledger } from './ledger.ts'
import type { PolicyStore } from './policy/store.ts'
import type { Sites } from './sites/sites.ts'
import type { Tickets } from './tickets/tickets.ts'

/**
 * Work on daemon itself. When a site has `selfWork: true`, the weekly report's
 * friction line carries "Draft a fix". The owner's press opens a campaign on a **copy** of that
 * repository whose contract must include the suite and a test that fails without the change; the
 * result is a branch `daemon/<id>`. Nothing is merged or installed. When it is delivered, code lists
 * every changed file and flags the sensitive ones.
 */

const SELF_WORK = 'self-work'

export class SelfWork {
  private readonly deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, sites: Sites, tickets: Tickets, now: () => Date
    send: (draft: OutboxDraft) => { itemId: string }, ownerThread: () => string | null
  }

  constructor(deps: SelfWork['deps']) {
    this.deps = deps
  }

  /** The site self-work runs on, if the owner turned it on for one. */
  site(): { name: string, path: string } | null {
    for (const [name, entry] of Object.entries(this.deps.policy.current().policy.sites.list)) {
      const site = entry.selfWork ? this.deps.sites.byName(name) : null
      if (site?.path) return { name, path: site.path }
    }
    return null
  }

  /** The "Draft a fix" press (`w:<week>:draft`); null when the press is not about self-work. */
  press(args: string, senderClass: string, actor: string): string | 'ignored' | null {
    const m = /^w:(\d{4}-W\d{2}):draft$/.exec(args)
    if (!m) return null
    if (senderClass !== 'owner') {
      this.deps.ledger.append({ kind: 'selfwork.refused', actor, subject: m[1]!, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    return this.draft(m[1]!)
  }

  draft(week: string): string {
    const site = this.site()
    const threadId = this.deps.ownerThread()
    if (site === null || threadId === null) return 'Self-work is off: no site has selfWork: true in Policy sites.list.'
    const row = this.deps.db.prepare('SELECT data FROM scorecards WHERE week = ?').get(week)
    const top = row === undefined ? undefined : (JSON.parse(String(row.data)) as { friction: Array<{ cls: string, count: number, legs: number }> }).friction[0]
    if (top === undefined) return `No friction was recorded for ${week}.`
    const { revision, policy } = this.deps.policy.current()
    const ticketId = this.deps.tickets.createForRoutine({
      routineId: SELF_WORK, revision: 1, policyRevision: revision, occurrenceAt: `${week}:${top.cls}`, threadId,
      title: `Draft a fix: ${top.cls}`.slice(0, 80),
      scope: [
        `Draft a fix in daemon's own repository for its most frequent friction in ${week}: ${top.cls}, ${top.count} times${top.legs > 0 ? ` in ${top.legs} legs` : ''}.`,
        'Find where daemon causes it, change the code so it stops, and add a test that fails without the change.',
        'You work on a copy; the result is a branch for the owner to review. Do not touch the running install, and do not weaken a guard to make a test pass.',
      ].join('\n'),
      criteria: ['`pnpm check` exits 0', 'A new test fails without the change and passes with it'],
      class: 'campaign', severity: 'next', budgetPct: policy.caps.perTicketPct, minutes: undefined, egressAllow: policy.tickets.egressAllow,
    })
    // Copy mode is forced: the owner's checkout and the running install stay as they are.
    this.deps.db.prepare("UPDATE tickets SET attach_path = ?, attach_mode = 'copy' WHERE ticket_id = ?").run(site.path, ticketId)
    this.deps.sites.attachTicket(ticketId)
    this.deps.ledger.append({ kind: 'selfwork.started', actor: 'owner', subject: ticketId, data: { week, friction: top.cls } })
    return `Drafting a fix for ${top.cls} on a copy of ${site.name}. The result will be a branch for you to review; nothing is merged or installed.`
  }

  /** After delivery: every changed file on the branch, with sensitive paths flagged (computed from the diff). */
  tick(): void {
    const rows = this.deps.db.prepare(`
      SELECT t.ticket_id, t.attach_path, t.thread_id FROM tickets t JOIN ticket_events e ON e.ticket_id = t.ticket_id AND e.kind = 'delivered'
      WHERE t.requester_kind = 'routine' AND t.requester_id = ? AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.kind = 'selfwork.reviewed' AND l.subject = t.ticket_id)
    `).all(SELF_WORK)
    const sensitive = this.deps.policy.current().policy.selfWork.sensitivePaths
    for (const row of rows) {
      const ticketId = String(row.ticket_id)
      let files: string[] = []
      try {
        files = execFileSync('git', ['-C', String(row.attach_path), 'diff', '--name-only', `HEAD...${resultBranch(ticketId)}`], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' })
          .split('\n').map(f => f.trim()).filter(Boolean)
      } catch {
        // No branch: the result went to a patch, or nothing was delivered.
      }
      const flagged = files.filter(f => sensitive.some(p => f.startsWith(p)))
      this.deps.ledger.append({ kind: 'selfwork.reviewed', actor: 'kernel', subject: ticketId, data: { files: files.length, flagged } })
      if (files.length === 0) continue
      this.deps.send({
        threadId: String(row.thread_id), purpose: 'result', idempotencyKey: `selfwork-files:${ticketId}`, ticketId,
        text: `Branch ${resultBranch(ticketId)} changes ${files.length} files: ${files.slice(0, 12).join(', ')}${files.length > 12 ? ', …' : ''}.${flagged.length > 0 ? ` Sensitive (read these closely): ${flagged.join(', ')}.` : ' None is under a sensitive path.'}`,
      })
    }
  }
}

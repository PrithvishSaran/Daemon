import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { type ConsoleRuns, LIVE_STAGES } from '@daemon/contract'
import type { Tickets, TicketSummary } from '../tickets/tickets.ts'

/**
 * The daemon app's Runs page: every piece of work still running with its worker's own progress
 * lines, what finished lately, and the latest things daemon recorded in its ledger, in words.
 */

const RECENT_SHOWN = 15
const PROGRESS_SHOWN = 6
const EVENTS_SHOWN = 60
/** Bookkeeping with nothing for the owner to read. */
const QUIET_KINDS = ['quota.scales']

export interface RunsDeps {
  readonly db: DatabaseSync
  readonly tickets: Tickets
  /** The machine a Ticket runs on, and whether that is this one. */
  readonly siteOf: (ticketId: string) => { name: string, local: boolean }
  readonly ticketsDir: string
  readonly now: () => Date
}

export function consoleRuns(deps: RunsDeps): ConsoleRuns {
  const all = deps.tickets.summaries(200)
  const live = all.filter(t => LIVE_STAGES.has(t.stage))
  const liveIds = new Set(live.map(t => t.ticketId))
  const titles = new Map(all.map(t => [t.ticketId, t.title]))
  const quiet = QUIET_KINDS.map(() => '?').join(', ')
  const events = deps.db.prepare(`SELECT at, kind, actor, subject, data FROM ledger WHERE kind NOT IN (${quiet}) ORDER BY seq DESC LIMIT ?`)
    .all(...QUIET_KINDS, EVENTS_SHOWN).map(r => ({
      at: String(r.at),
      kind: String(r.kind),
      actor: String(r.actor),
      text: eventText(String(r.kind), r.subject === null ? null : String(r.subject), r.data === null ? {} : JSON.parse(String(r.data)) as Record<string, unknown>, titles),
    }))
  return {
    at: deps.now().toISOString(),
    live: live.map(t => run(deps, t)),
    recent: all.filter(t => !liveIds.has(t.ticketId)).slice(0, RECENT_SHOWN).map(t => run(deps, t)),
    events,
  }
}

function run(deps: RunsDeps, t: TicketSummary): ConsoleRuns['live'][number] {
  const site = deps.siteOf(t.ticketId)
  const leg = deps.db.prepare('SELECT number, started_at, ended_at FROM legs WHERE ticket_id = ? ORDER BY number DESC LIMIT 1').get(t.ticketId)
  const progress = leg === undefined ? [] : deps.db.prepare('SELECT text, at FROM baton_progress WHERE ticket_id = ? AND leg = ? ORDER BY seq DESC LIMIT ?')
    .all(t.ticketId, Number(leg.number), PROGRESS_SHOWN).map(p => ({ text: String(p.text), at: String(p.at) })).reverse()
  return {
    ticketId: t.ticketId,
    title: t.title,
    class: t.class,
    stage: t.stage,
    reason: t.reason,
    site: site.name,
    createdAt: t.createdAt,
    legs: t.legs,
    leg: leg === undefined ? null : { number: Number(leg.number), startedAt: String(leg.started_at), endedAt: leg.ended_at === null ? null : String(leg.ended_at) },
    progress,
    lastReport: t.lastReport,
    files: site.local && hasFiles(join(deps.ticketsDir, t.ticketId, 'work')),
  }
}

/** Anything besides git's own folder: a Ticket that only read or ran commands leaves an empty work folder. */
function hasFiles(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).some(name => name !== '.git')
}

/** One ledger row in words; the kind itself when there is no wording for it. */
export function eventText(kind: string, subject: string | null, data: Record<string, unknown>, titles: ReadonlyMap<string, string>): string {
  const work = subject !== null && titles.has(subject) ? `"${titles.get(subject)}"` : 'a piece of work'
  const n = (key: string) => Number(data[key] ?? 0)
  switch (kind) {
    case 'ticket.created': return `New work: ${work}`
    case 'leg.started': return `A worker started on ${work}`
    case 'leg.ended': return `A worker finished a leg of ${work}${typeof data.status === 'string' ? ` (${data.status})` : ''}`
    case 'check.opened': return `The checker started on ${work}`
    case 'check.ended': return `The checker finished ${work}${typeof data.verdict === 'string' ? ` (${data.verdict})` : ''}`
    case 'baton.run': return `A worker ran a check command for ${work}`
    case 'ticket.parked': return `${work} is waiting for you`
    case 'ticket.resumed': return `${work} resumed`
    case 'ticket.stopped': return `${work} was stopped`
    case 'ticket.failed': return `${work} failed`
    case 'ticket.delivered': return `${work} was delivered`
    case 'question.asked': return 'Asked you a question'
    case 'question.answered': return 'Got your answer'
    case 'memory.derived': return n('accepted') > 0 ? `Learned ${n('accepted')} new thing${n('accepted') === 1 ? '' : 's'} about you from recent chat` : 'Read recent chat for things to remember (nothing new)'
    case 'memory.dreamed': return `Night review of what it knows about you (${n('inductive')} new pattern${n('inductive') === 1 ? '' : 's'}, ${n('superseded')} updated)`
    case 'memory.forgot': return `Forgot what you asked (${n('facts')} fact${n('facts') === 1 ? '' : 's'})`
    case 'learn.rule-kept': return 'Kept a house rule you approved'
    case 'learn.rule-rollback': return 'Rolled back a house rule'
    case 'learn.card-staged': return 'Drafted a lesson from your correction'
    case 'learn.capture': return 'Noted a correction for the nightly learner'
    case 'site.online': return `${subject ?? 'A machine'} came online`
    case 'site.offline': return `${subject ?? 'A machine'} went offline`
    case 'site.lent': return `Lent ${String(data.machine)}:${String(data.name)} from the app`
    case 'ticket.files-placed': return `The files you sent went into ${work}`
    case 'files.pruned': return `Removed ${n('removed')} sent file set${n('removed') === 1 ? '' : 's'} older than ${n('days')} days`
    case 'routine.ran': return `Ran a routine${subject === null ? '' : ` (${subject})`}`
    case 'backup.done': return 'Backed itself up'
    case 'backup.verified': return data.result === 'ok' ? 'Checked its latest backup (it opens cleanly)' : `Checked its latest backup: ${String(data.result)}`
    case 'backup.failed': return 'A backup failed'
    case 'backup.pruned': return 'Removed old backups'
    case 'scorecard.week': return `Wrote the weekly scorecard${subject === null ? '' : ` (${subject})`}`
    case 'watch.failing': return `A check started failing${typeof data.detail === 'string' ? `: ${data.detail}` : ''}`
    case 'watch.recovered': return 'A failing check recovered'
    case 'watch.compiled': return 'Took in a check'
    case 'routine.compiled': return 'Took in a routine'
    case 'evolve.gate': return data.open === true ? 'Self-improvement is allowed to run' : `Self-improvement held back${typeof data.reason === 'string' ? ` (${data.reason})` : ''}`
    case 'site.created': return `Added the ${data.kind === 'repo' ? 'folder' : 'machine'} "${String(data.name)}"`
    case 'site.joined': return `The machine "${String(data.name)}" joined`
    case 'site.renamed': return `Renamed "${String(data.from)}" to "${String(data.to)}"`
    case 'site.removed': return `Removed "${String(data.name)}"`
    case 'site.verified': return `Learned ${n('commands')} check command${n('commands') === 1 ? '' : 's'} for a machine`
    case 'digest.sent': return 'Sent you the daily digest'
    case 'identity.paired': return 'Paired a new account'
    case 'policy.revision': return `Settings changed${typeof data.reason === 'string' ? `: ${data.reason}` : ''}`
    case 'kernel.boot': return 'daemon started'
    case 'kernel.stop': return 'daemon stopped'
    case 'kernel.paused': return 'Paused'
    case 'kernel.resumed': return 'Resumed'
    case 'platform.changed': return `Chat platform ${subject ?? ''} changed`.trim()
    case 'adapter.stopped': return `The ${subject ?? 'chat'} connection stopped`
    case 'identity.owner': return 'Linked an account to you'
    default: return subject === null ? kind : `${kind} · ${titles.get(subject) ?? subject}`
  }
}

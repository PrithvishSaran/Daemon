import { createHash } from 'node:crypto'
import { type TicketView, resultBranch, workBaseExpr } from '@daemon/contract'
import { KernelError, withReadOnly } from '@daemon/core'
import { type AcpDeps, type AcpSession, handsRoute, openAcp } from './acp.ts'
import { CONTINUE_PROMPT, campaignPrompt, ritualPrompt } from './ritual.ts'
import { type Activity, isStalled } from './watchdog.ts'
import { withHands } from './hands.ts'
import { type Place, SiteOffline, type SitesPipe, placeOf } from './place.ts'
import { fetchResult } from './workspace.ts'

/**
 * One leg: a fresh worker session in the hands world for one Ticket. `quick` is one
 * turn, `task` re-prompts the same session while its handoff says `continue`, and a campaign leg
 * is one turn in a fresh session over the shared baton and the Ticket's git worktree. The relay
 * tells the kernel how the leg ended; the kernel decides what that means from the handoff.
 */

export interface LegDeps extends AcpDeps {
  readonly dbPath: string
  /** How often a running leg checks for a stop, the kill switch or a stall. */
  readonly pollMs?: number
  /** The kernel's `sites` pipe, for Tickets that run on a remote site; absent on a brain with no link. */
  readonly sitesPipe?: SitesPipe
}

export type LegEnded = 'idle' | 'crashed' | 'budget' | 'timeout' | 'stopped' | 'interrupted' | 'stalled'

export { placeholderToken } from './acp.ts'

const RESTARTED: ReadonlySet<string | undefined> = new Set(['crashed', 'stalled', 'interrupted'])
/** How long a cancelled stalled turn gets to wind down before the leg ends anyway. */
const QUIESCE_MS = 10_000

export async function runLeg(deps: LegDeps, ticketId: string, signal: AbortSignal): Promise<{ ended: LegEnded, rounds: number }> {
  const { ticket, inbox } = await deps.kernel.call('tickets.get', { ticketId })
  const { policy } = await deps.kernel.call('policy.current', {})
  const restarted = RESTARTED.has(ticket.lastReport?.status)
  let place: Place
  try {
    place = await placeOf(deps, ticketId)
  } catch (e) {
    // Its machine went away between the offer and now: no leg is started, and it waits.
    if (e instanceof SiteOffline) return { ended: 'interrupted', rounds: 0 }
    throw e
  }
  const { legId, number } = await deps.kernel.call('legs.start', { ticketId, sessionId: `leg-${ticketId}-${ticket.legs + 1}` })
  const campaign = ticket.class === 'campaign'

  let ended: LegEnded = 'crashed'
  let rounds = 0
  let error: string | undefined
  let acp: AcpSession | undefined
  try {
    const { bearer } = await deps.kernel.call('hands.mint', { ticketId, leg: number })
    const { attached, mode, name } = ticket.workspace
    const work = await withHands(place.target, h => h.workPrepare({ ticketId, campaign, workspace: { attached, mode, name }, maxMb: policy.tickets.attachMaxMb }))
    // Files sent with the request live on this machine's disk, so only a local leg receives them.
    if (!place.remote) await deps.kernel.call('tickets.placeSent', { ticketId })
    const brief = await deps.kernel.call('brief.for', { ticketId, session: `leg-${number}`, role: 'worker' })
    acp = await openAcp(deps, {
      ticketId, session: `leg-${number}`, cwd: work, bearer, role: campaign ? 'campaign' : 'worker', brokerRole: 'worker', ...handsRoute(policy, 'worker'),
      taskClass: ticket.class, ...brief.site === null ? {} : { site: brief.site }, place,
    })
    const minutes = campaign ? policy.tickets.legMinutes : ticket.minutes ?? 60
    const deadline = Date.now() + minutes * 60_000
    let prompt = campaign
      ? campaignPrompt(ticket, await deps.kernel.call('campaign.view', { ticketId }), inbox, { leg: number, restarted, brief: brief.text })
      : ritualPrompt(ticket, inbox, { leg: number, restarted, brief: brief.text })

    while (true) {
      rounds++
      acp.activity.touch()
      const stop = watch(deps, ticketId, deadline, signal, { activity: acp.activity, stallMs: policy.tickets.stallSeconds * 1000 })
      const turn = acp.connection.prompt({ sessionId: acp.sessionId, prompt: [{ type: 'text', text: prompt }] }).then(r => r.stopReason, (e: unknown) => ({ error: describe(e) }))
      const outcome = await Promise.race([turn, acp.exited, stop.reason])
      stop.cancel()
      if (outcome === 'stopped' || outcome === 'timeout' || outcome === 'interrupted' || outcome === 'stalled') {
        // Triage: cancel the turn and wait for quiescence before the leg ends.
        await acp.connection.cancel({ sessionId: acp.sessionId }).catch(() => {})
        if (outcome === 'stalled') {
          await Promise.race([turn, acp.exited, new Promise(resolve => setTimeout(resolve, QUIESCE_MS))])
          error = `no activity for ${policy.tickets.stallSeconds} s and nothing in flight`
        }
        ended = outcome
        break
      }
      if (outcome === 'exited') {
        error = 'the worker process exited'
        break
      }
      if (typeof outcome === 'object') {
        // A failed step is explained by the Ticket first: a stop revokes the leg's bearer and a
        // broker refusal parks the Ticket, both before the worker's call fails. A kernel that cannot
        // be asked (restarting) explains nothing: the step's own error stands.
        const now = await deps.kernel.call('tickets.get', { ticketId }).then(r => r.ticket, () => null)
        ended = now?.stage === 'stopped' ? 'stopped' : now?.reason?.startsWith('budget') ? 'budget' : 'crashed'
        error = outcome.error
        break
      }
      ended = 'idle'
      if (!continues(deps.dbPath, ticket, number, rounds, deadline, policy.tickets.resetAfterCompactions)) break
      prompt = CONTINUE_PROMPT
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    ended = 'crashed'
  } finally {
    await acp?.close()
  }
  // A remote leg whose link dropped did not crash: it ends `interrupted` and waits for the site.
  if (place.remote && (ended === 'crashed' || ended === 'stalled') && !(await stillLinked(deps, ticketId))) {
    ended = 'interrupted'
    error = `the link to ${place.site} dropped during the leg`
  }
  let delivered: string | undefined
  try {
    delivered = await deliver(place, ticket, number)
  } catch (e) {
    delivered = `not delivered: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`
  }
  await observe(place, deps, ticketId, legId, acp?.sessionId)
  await shareWork(place, ticketId).catch(() => {})
  const workMark = await workMarkOf(place, ticketId).catch(() => undefined)
  await untilAnswered(() => deps.kernel.call('legs.end', {
    legId, ended, rounds, ...error === undefined ? {} : { error: error.slice(0, 2000) }, ...delivered === undefined ? {} : { delivered: delivered.slice(0, 600) },
    ...workMark === undefined ? {} : { workMark },
  }), signal)
  return { ended, rounds }
}

/**
 * The leg's end, told until the kernel answers: a leg that ends while the kernel restarts would
 * otherwise be closed as lost on reconnect, and how it really ended (its result) would be gone. The
 * leg keeps its slot meanwhile. A host shutting down gives up; its next start closes the leg.
 */
async function untilAnswered(call: () => Promise<unknown>, signal: AbortSignal): Promise<void> {
  for (;;) {
    try {
      await call()
      return
    } catch (e) {
      if (e instanceof KernelError || signal.aborted) throw e
    }
    await new Promise(resolve => setTimeout(resolve, END_RETRY_MS))
  }
}

const END_RETRY_MS = 2000

/**
 * On POSIX, dsh's file tool creates every new file 0600; on the work folder's ACL that masks out the
 * brain's read entry, so the result could not be handed over (`ticket.files-failed`, EACCES). The
 * hands daemon, which owns the files, gives the group read where it is missing. Windows ACLs have no mask.
 */
async function shareWork(place: Place, ticketId: string): Promise<void> {
  if (place.platform === 'win32') return
  await withHands(place.target, async (h) => {
    await h.exec({ ticketId, cwd: await h.workLocate(ticketId), command: 'find . ! -perm -g+r -exec chmod g+rX {} +', timeoutSeconds: 120 })
  })
}

/** A digest of the work folder's HEAD and uncommitted changes: two legs ending on the same one changed nothing. */
async function workMarkOf(place: Place, ticketId: string): Promise<string | undefined> {
  return withHands(place.target, async (h) => {
    const cwd = await h.workLocate(ticketId)
    const head = await h.exec({ ticketId, cwd, command: 'git rev-parse HEAD', timeoutSeconds: 30 })
    const status = await h.exec({ ticketId, cwd, command: 'git status --porcelain', timeoutSeconds: 30 })
    if (head.exitCode !== 0 || status.exitCode !== 0) return undefined
    return createHash('sha256').update(`${head.output.trim()}\n${status.output}`).digest('hex').slice(0, 32)
  })
}

/**
 * Hands an attached copy's result back after a leg: the hands daemon commits what the worker
 * left; a git folder's result is then fetched into the owner's repository on this machine. Returns
 * where it went, for the result message; undefined without a folder.
 */
async function deliver(place: Place, ticket: TicketView, leg: number): Promise<string | undefined> {
  const { attached, mode, name } = ticket.workspace
  if (attached === null || mode !== 'copy') return undefined
  const { commit, work, stat } = await withHands(place.target, async (h) => {
    const commit = await h.workCommit({ ticketId: ticket.ticketId, leg, name, attached })
    const work = await h.workLocate(ticket.ticketId)
    // On a site the owner pulls the result; the message shows what changed.
    const stat = place.remote && commit?.repository === true ? (await h.exec({ ticketId: ticket.ticketId, cwd: work, command: diffStatLine(place.platform), timeoutSeconds: 60 })).output.trim() : ''
    return { commit, work, stat }
  })
  if (commit === null) return undefined
  if (commit.repository && place.remote) {
    const summary = stat.split('\n').at(-1)?.trim() ?? ''
    if (summary === '') return `on ${place.site}: no changes to ${attached}`
    const branch = resultBranch(ticket.ticketId)
    return [`on ${place.site}: ${summary}`, `To take it, run on ${place.site} in ${attached}: git fetch "${work}" HEAD:${branch}`].join('\n')
  }
  if (commit.repository) return fetchResult(attached, work, ticket.ticketId)
  return commit.patchFile === null ? `no changes to ${attached}` : `patch ${commit.patchFile} (apply in ${attached} with git apply)`
}

/** What the leg ran into, read from its session log where it ran. Field notes are best effort: a failure here never fails the leg. */
async function observe(place: Place, deps: LegDeps, ticketId: string, legId: string, dshSessionId: string | undefined): Promise<void> {
  if (dshSessionId === undefined) return
  try {
    const observation = await withHands(place.target, h => h.workObserve(ticketId, dshSessionId))
    await deps.kernel.call('sites.observe', { legId, dshSessionId, observation })
  } catch {
    // The next leg's brief is simply as it was.
  }
}

/**
 * Only a `task` takes another round in the same session, while its handoff says `continue` and the
 * session has not compacted `resetAfter` times (a planned reset: the next leg starts clean).
 */
function continues(dbPath: string, ticket: TicketView, leg: number, rounds: number, deadline: number, resetAfter: number): boolean {
  if (ticket.class !== 'task' || rounds >= ticket.maxRounds || Date.now() >= deadline) return false
  return withReadOnly(dbPath, (db) => {
    const handoff = db.prepare('SELECT handoff FROM baton_handoffs WHERE ticket_id = ? AND leg = ?').get(ticket.ticketId, leg)
    const compactions = Number(db.prepare('SELECT COUNT(*) AS n FROM baton_compactions WHERE ticket_id = ? AND leg = ?').get(ticket.ticketId, leg)!.n)
    return handoff !== undefined && (JSON.parse(String(handoff.handoff)) as { status: string }).status === 'continue' && compactions < resetAfter
  })
}

/**
 * Whether the Ticket's machine is still linked. A child's stdio can close a moment before the kernel
 * hears the link drop, so a remote leg gets a few seconds before it is called a crash.
 */
async function stillLinked(deps: LegDeps, ticketId: string): Promise<boolean> {
  const deadline = Date.now() + LINK_GRACE_MS
  while (true) {
    try {
      if (!(await deps.kernel.call('sites.execFor', { ticketId })).linked) return false
    } catch {
      return true
    }
    if (Date.now() >= deadline) return true
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

const LINK_GRACE_MS = 5000

/** The change list of a result: the work folder's commits since it was made, in the site's shell. */
function diffStatLine(platform: string): string {
  return `git diff --stat ${workBaseExpr(platform)} HEAD`
}

/** An ACP error with its JSON-RPC `data` (an agent's "Internal error" carries the real cause there). */
export function describe(error: unknown): string {
  const data = (error as { data?: unknown } | null)?.data
  return data === undefined ? String(error) : `${String(error)} ${JSON.stringify(data)}`
}

type Watched = 'stopped' | 'timeout' | 'interrupted' | 'stalled'

/**
 * Resolves when the Ticket is stopped or paused, the wall-time budget runs out, the host is
 * shutting down, or the watchdog sees a stall (no heartbeat and no second signal).
 */
function watch(deps: LegDeps, ticketId: string, deadline: number, signal: AbortSignal, dog: { activity: Activity, stallMs: number }): { reason: Promise<Watched>, cancel: () => void } {
  let timer: NodeJS.Timeout | undefined
  let done = false
  const reason = new Promise<Watched>((resolve) => {
    const check = async () => {
      if (done) return
      if (signal.aborted) return resolve('interrupted')
      if (Date.now() >= deadline) return resolve('timeout')
      if (isStalled({ lastAt: dog.activity.lastAt, toolsInFlight: dog.activity.toolsInFlight, streamsOpen: deps.broker.streamsOpen(ticketId), now: Date.now(), stallMs: dog.stallMs })) return resolve('stalled')
      try {
        const [{ ticket }, { paused }] = await Promise.all([deps.kernel.call('tickets.get', { ticketId }), deps.kernel.call('relay.runnable', { max: 1 })])
        if (ticket.stage === 'stopped' || paused) return resolve('stopped')
      } catch {
        // The kernel is briefly unreachable; the next check decides.
      }
      if (!done) timer = setTimeout(() => void check(), deps.pollMs ?? 2000)
    }
    timer = setTimeout(() => void check(), deps.pollMs ?? 2000)
  })
  return { reason, cancel: () => { done = true; clearTimeout(timer) } }
}


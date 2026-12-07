import type { Stage } from '@daemon/contract'

/**
 * Stage derivation: computed from stored records, never stored, so a restart never
 * loses where a Ticket was. Events and leg reports share one order through `afterEventSeq`.
 */

export interface StageFacts {
  readonly events: ReadonlyArray<{ readonly seq: number, readonly kind: string, readonly reason: string | null }>
  /** Oldest first. */
  readonly reports: ReadonlyArray<{ readonly status: string, readonly summary: string, readonly afterEventSeq: number }>
  readonly legRunning: boolean
  readonly openQuestion: boolean
  readonly checking: boolean
  readonly maxRestarts: number
  /** The Ticket's machine is a remote site with no live link. */
  readonly siteOffline?: boolean
  /** The Ticket's machine is this install's, and its hands world may get no work: the audit failed or is required and missing. */
  readonly siteAudit?: boolean
}

export interface DerivedStage {
  readonly stage: Stage
  readonly reason: string | null
}

export function deriveStage(facts: StageFacts): DerivedStage {
  const ended = facts.events.find(e => e.kind === 'stop' || e.kind === 'revoked')
  if (ended) return { stage: 'stopped', reason: ended.reason ?? ended.kind }

  const lastSeq = (kind: string) => facts.events.reduce((max, e) => (e.kind === kind && e.seq > max ? e.seq : max), 0)
  const resumedAt = lastSeq('resume')

  // Consecutive crashed legs since the last resume: the owner's resume is a fresh set of attempts.
  // A stall counts as a crash; a host restart under a leg (`interrupted`) neither counts nor breaks the run.
  let crashes = 0
  let last: string | null = null
  for (let i = facts.reports.length - 1; i >= 0; i--) {
    const report = facts.reports[i]!
    if (report.afterEventSeq < resumedAt) break
    if (report.status === 'interrupted') continue
    if (report.status !== 'crashed' && report.status !== 'stalled') break
    last ??= report.summary
    crashes++
  }
  if (crashes >= facts.maxRestarts) return { stage: 'failed', reason: last }

  const parkedAt = lastSeq('park')
  if (parkedAt > resumedAt) {
    const reason = facts.events.find(e => e.seq === parkedAt)!.reason
    // Parked for a person's answer: the stage says so, whether or not the question is still open.
    return { stage: reason === 'waiting-person' ? 'waiting-person' : 'parked', reason }
  }
  if (facts.openQuestion) return { stage: 'waiting-person', reason: null }
  if (facts.checking) return { stage: 'checking', reason: null }
  if (lastSeq('delivered') > resumedAt) return { stage: 'ready', reason: null }
  if (facts.legRunning) return { stage: 'running', reason: null }
  // Derived, never stored: the moment the link is back it is queued again, with nothing to resume.
  if (facts.siteOffline === true) return { stage: 'parked', reason: 'site-offline' }
  if (facts.siteAudit === true) return { stage: 'parked', reason: 'site-audit' }
  return { stage: 'queued', reason: null }
}

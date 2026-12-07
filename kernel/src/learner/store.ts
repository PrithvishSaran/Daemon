import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type CandidateDraft, CandidateDraftSchema, type Episode, EpisodeSchema, type Span } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { type LessonCards, LessonRefused } from '../rules/cards.ts'
import { gateG1 } from './g1.ts'

export type StageResult = { candidateId: string, status: 'staged' } | { candidateId: string | null, status: 'rejected', reason: string }

/**
 * The learner's staging: episodes as Capture labelled them, and candidate lessons that
 * pass G1 staged with their counters at zero. Nothing here goes live; admission is Consolidate's.
 */
export class LearnerStore {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly now: () => Date
  /** Where a `rule` lesson goes: a card for the owner's Keep, never the library. */
  private readonly cards: LessonCards | null

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date, cards?: LessonCards }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.now = deps.now
    this.cards = deps.cards ?? null
  }

  /** Stores an episode once per (kind, ref, trigger); returns its id and whether it is new. */
  episode(input: Episode): { episodeId: string, created: boolean } {
    const episode = EpisodeSchema.parse(input)
    return transaction(this.db, () => {
      const existing = this.db.prepare('SELECT episode_id FROM learn_episodes WHERE kind = ? AND ref = ? AND trigger = ?').get(episode.kind, episode.ref, episode.trigger)
      if (existing) return { episodeId: String(existing.episode_id), created: false }
      const episodeId = uuidv7(this.now().getTime())
      this.db.prepare('INSERT INTO learn_episodes (episode_id, kind, ref, trigger, outcome, spans, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(episodeId, episode.kind, episode.ref, episode.trigger, episode.outcome, JSON.stringify(episode.spans), this.now().toISOString())
      this.ledger.append({ kind: 'learn.episode', actor: 'learner', subject: episodeId, data: { kind: episode.kind, ref: episode.ref, trigger: episode.trigger, spans: episode.spans.length } })
      return { episodeId, created: true }
    })
  }

  /** Which skills a session loaded; a load is counted once per session. */
  recordLoads(sessionId: string, ticketId: string | null, skills: readonly string[]): number {
    let recorded = 0
    for (const skill of skills) {
      recorded += Number(this.db.prepare('INSERT INTO skill_loads (session_id, skill, ticket_id, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(sessionId, skill, ticketId, this.now().toISOString()).changes)
    }
    return recorded
  }

  spans(episodeId: string): { outcome: string, spans: Span[] } {
    const row = this.db.prepare('SELECT outcome, spans FROM learn_episodes WHERE episode_id = ?').get(episodeId)
    if (!row) throw new Error(`no episode ${episodeId}`)
    return { outcome: String(row.outcome), spans: JSON.parse(String(row.spans)) as Span[] }
  }

  /** G1, the rejected buffer and the library's own rules, then staging. Each draft stands alone. */
  stage(episodeId: string, drafts: readonly CandidateDraft[]): StageResult[] {
    const episode = this.spans(episodeId)
    return drafts.map((input) => {
      const parsed = CandidateDraftSchema.safeParse(input)
      if (!parsed.success) return { candidateId: null, status: 'rejected' as const, reason: `malformed: ${parsed.error.issues[0]?.message ?? 'invalid'}` }
      const draft = parsed.data
      if (draft.kind === 'rule') return this.stageRule(episodeId, draft, episode)
      return transaction(this.db, () => {
        const g1 = gateG1(draft, episode)
        const reason = g1.refused ?? this.recentlyRejected(draft) ?? this.libraryProblem(draft)
        const candidateId = this.insert(episodeId, draft, g1.origins, reason)
        if (reason !== null) {
          this.ledger.append({ kind: 'learn.refused', actor: 'learner', subject: candidateId, data: { skill: draft.skill, reason } })
          return { candidateId, status: 'rejected' as const, reason }
        }
        this.ledger.append({ kind: 'learn.staged', actor: 'learner', subject: candidateId, data: { kind: draft.kind, skill: draft.skill, origins: g1.origins } })
        return { candidateId, status: 'staged' as const }
      })
    })
  }

  /**
   * A `rule` lesson: G1 in full, and it must rest on the owner's own words; then a
   * lesson card on the Thread of the correction. An agent's own rule waits under `/lessons`.
   */
  private stageRule(episodeId: string, draft: CandidateDraft, episode: { outcome: string, spans: Span[] }): StageResult {
    const refuse = (reason: string): StageResult => {
      this.ledger.append({ kind: 'learn.refused', actor: 'learner', subject: episodeId, data: { kind: 'rule', reason } })
      return { candidateId: null, status: 'rejected', reason }
    }
    if (this.cards === null) return refuse('house rules are not available')
    const g1 = gateG1(draft, episode)
    if (g1.refused !== null) return refuse(g1.refused)
    const row = this.db.prepare('SELECT kind, ref, trigger FROM learn_episodes WHERE episode_id = ?').get(episodeId)!
    const correction = row.trigger === 'correction'
    if (correction && !g1.origins.includes('owner')) return refuse('a lesson from a correction must rest on the owner\'s own words')
    const thread = row.kind === 'desk' ? this.db.prepare('SELECT thread_id FROM desk_bindings WHERE session_id = ?').get(String(row.ref)) : undefined
    try {
      const { cardId } = this.cards.stage({
        origin: correction ? 'correction' : 'agent', text: draft.delta, surface: draft.surface ?? 'work', scope: draft.scope,
        threadId: thread ? String(thread.thread_id) : null, episodeId,
      })
      return { candidateId: cardId, status: 'staged' }
    } catch (error) {
      if (error instanceof LessonRefused) return refuse(error.message)
      throw error
    }
  }

  private insert(episodeId: string, d: CandidateDraft, origins: readonly string[], reason: string | null): string {
    const candidateId = uuidv7(this.now().getTime())
    const at = this.now().toISOString()
    this.db.prepare(`
      INSERT INTO candidates (candidate_id, episode_id, kind, skill, description, delta, scope, "check", evidence, origins, delta_hash, status, reason, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(candidateId, episodeId, d.kind, d.skill, d.description, d.delta, JSON.stringify(d.scope), d.check, JSON.stringify(d.evidence),
      JSON.stringify(origins), deltaHash(d), reason === null ? 'staged' : 'rejected', reason, at, reason === null ? null : at)
    return candidateId
  }

  /** The same lesson rejected within `rejectDays` is not proposed again. */
  private recentlyRejected(d: CandidateDraft): string | null {
    const days = this.policy.current().policy.learner.rejectDays
    const since = new Date(this.now().getTime() - days * 86_400_000).toISOString()
    const hit = this.db.prepare("SELECT reason FROM candidates WHERE delta_hash = ? AND buffered = 1 AND decided_at >= ? LIMIT 1").get(deltaHash(d), since)
    return hit ? `rejected within the last ${days} days (${String(hit.reason).slice(0, 120)})` : null
  }

  /** A new skill must not exist yet; a refinement or scope change needs an active, unlocked skill. */
  private libraryProblem(d: CandidateDraft): string | null {
    const skill = this.db.prepare('SELECT status, locked FROM skills WHERE name = ?').get(d.skill)
    if (d.kind === 'skill-add') return skill ? `a skill named ${d.skill} already exists` : null
    if (!skill || skill.status !== 'active') return `no active skill named ${d.skill}`
    return skill.locked === 1 ? `${d.skill} is locked by the owner` : null
  }
}

/** One lesson's identity, whatever episode it came from: kind, skill and the rule text without spacing or case. */
export function deltaHash(d: Pick<CandidateDraft, 'kind' | 'skill' | 'delta'>): string {
  return createHash('sha256').update(`${d.kind}\n${d.skill}\n${d.delta.replace(/\s+/g, ' ').trim().toLowerCase()}`).digest('hex')
}

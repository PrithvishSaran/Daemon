import type { Policy } from './policy.ts'

/**
 * Learning modes: one choice for the owner instead of eight knobs. `custom` reads the knobs and
 * `caps.learningDailyPct` as written in Policy; the other three set them here. Seeds stay at 3 or
 * more in every mode, because G2 cannot tell a gain from noise with fewer.
 */

export type LearningMode = Policy['learner']['mode']

export interface LearningSettings {
  /** Daily learning budget in weekly-%; null is no cap. */
  readonly capPct: number | null
  readonly seeds: number
  readonly editBudget: number
  readonly minReplays: number
  readonly replayMinutes: number
  readonly effort: Policy['learner']['effort']
  readonly retentionPerNight: number
  /** Spend on the candidates with the most in-scope evidence first. */
  readonly strongestFirst: boolean
}

export const LEARNING_MODES: Readonly<Record<Exclude<LearningMode, 'custom'>, LearningSettings & { readonly label: string, readonly blurb: string }>> = {
  low: {
    label: 'Low usage',
    blurb: 'At most 0.5 weekly-% a day: one lesson tested per night, short low-effort replays.',
    capPct: 0.5, seeds: 3, editBudget: 1, minReplays: 2, replayMinutes: 10, effort: 'low', retentionPerNight: 2, strongestFirst: true,
  },
  efficient: {
    label: 'Efficient',
    blurb: 'At most 1.5 weekly-% a day: the lessons with the most evidence are tested first, so the budget goes where a gain is likeliest.',
    capPct: 1.5, seeds: 3, editBudget: 3, minReplays: 2, replayMinutes: 15, effort: 'medium', retentionPerNight: 3, strongestFirst: true,
  },
  high: {
    label: 'High learning',
    blurb: 'At most 4 weekly-% a day: more lessons, five seeds each, longer high-effort replays.',
    capPct: 4, seeds: 5, editBudget: 8, minReplays: 3, replayMinutes: 30, effort: 'high', retentionPerNight: 10, strongestFirst: false,
  },
}

/** The settings the nightly loop runs with. */
export function learningSettings(policy: Policy): LearningSettings {
  const { learner } = policy
  if (learner.mode !== 'custom') return LEARNING_MODES[learner.mode]
  return {
    capPct: policy.caps.learningDailyPct,
    seeds: learner.seeds,
    editBudget: learner.editBudget,
    minReplays: learner.minReplays,
    replayMinutes: learner.replayMinutes,
    effort: learner.effort,
    retentionPerNight: learner.retentionPerNight,
    strongestFirst: false,
  }
}

/** One line for the owner: the mode and what it spends. */
export function learningModeLine(policy: Policy): string {
  const { learner } = policy
  if (learner.mode !== 'custom') return `${LEARNING_MODES[learner.mode].label} (${learner.mode}): ${LEARNING_MODES[learner.mode].blurb}`
  const s = learningSettings(policy)
  return `Custom: ${s.capPct === null ? 'no daily cap' : `at most ${s.capPct} weekly-% a day`}, ${s.seeds} seeds, ${s.editBudget} lessons a night, ${s.replayMinutes}-minute ${s.effort}-effort replays`
}

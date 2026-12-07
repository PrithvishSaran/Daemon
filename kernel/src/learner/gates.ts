import type { SkillScope } from '@daemon/contract'

/**
 * Gates G2 and G3 over paired replays. For each in-scope replay, the gain is the pass
 * rate with the candidate minus without it. One run flipping (1 / seeds) is noise: a replay helped or
 * regressed only beyond it. G2: the mean gain is positive and at least one replay was helped. G3: no
 * replay regressed. A candidate passing G2 but not G3 is narrowed to the projects (or task classes)
 * it helped, when that scope excludes every regressed replay, and only once; otherwise rejected.
 */

export interface PairedResult {
  readonly replayId: string
  readonly project: string
  readonly taskClass: string
  readonly with: readonly boolean[]
  readonly without: readonly boolean[]
}

export type GateVerdict =
  | { readonly verdict: 'wait', readonly reason: string }
  | { readonly verdict: 'admit', readonly reason: string, readonly gain: number }
  | { readonly verdict: 'narrow', readonly reason: string, readonly gain: number, readonly scope: SkillScope }
  | { readonly verdict: 'reject', readonly reason: string, readonly gain: number }

export function judge(results: readonly PairedResult[], options: { seeds: number, minReplays: number, alreadyNarrowed: boolean, scope: SkillScope }): GateVerdict {
  const complete = results.filter(r => r.with.length >= options.seeds && r.without.length >= options.seeds)
  if (complete.length < options.minReplays) return { verdict: 'wait', reason: `${complete.length} of ${options.minReplays} in-scope replays have all ${options.seeds} runs per arm` }
  const rate = (runs: readonly boolean[]) => runs.filter(Boolean).length / runs.length
  const noise = 1 / options.seeds + 1e-9
  const gains = complete.map(r => ({ r, gain: rate(r.with) - rate(r.without) }))
  const mean = gains.reduce((sum, g) => sum + g.gain, 0) / gains.length
  const helped = gains.filter(g => g.gain > noise).map(g => g.r)
  const regressed = gains.filter(g => g.gain < -noise).map(g => g.r)
  const summary = `mean gain ${mean.toFixed(2)} over ${gains.length} replays; ${helped.length} helped, ${regressed.length} regressed`
  if (mean <= 0) return { verdict: 'reject', reason: `G2: no gain (${summary})`, gain: mean }
  if (helped.length === 0) return { verdict: 'reject', reason: `G2: no replay gained beyond noise, one flipped run of ${options.seeds} (${summary})`, gain: mean }
  if (regressed.length === 0) return { verdict: 'admit', reason: `G2 and G3 pass (${summary})`, gain: mean }
  if (options.alreadyNarrowed) return { verdict: 'reject', reason: `G3: still regresses after narrowing (${summary})`, gain: mean }
  const scope = narrowTo(helped, regressed, options.scope)
  if (scope === null) return { verdict: 'reject', reason: `G3: regresses in scope and no narrower scope separates it (${summary})`, gain: mean }
  return { verdict: 'narrow', reason: `G3: regressed ${regressed.map(r => r.replayId.slice(0, 8)).join(', ')}; narrowed (${summary})`, gain: mean, scope }
}

/** Projects first, then task classes: the helped set's values, if none of the regressed replays share them. */
function narrowTo(helped: readonly PairedResult[], regressed: readonly PairedResult[], scope: SkillScope): SkillScope | null {
  const projects = [...new Set(helped.map(r => r.project))]
  if (!regressed.some(r => projects.includes(r.project))) return { ...scope, projects }
  const taskClasses = [...new Set(helped.map(r => r.taskClass))] as NonNullable<SkillScope['taskClasses']>
  if (!regressed.some(r => (taskClasses as readonly string[]).includes(r.taskClass))) return { ...scope, taskClasses }
  return null
}

/** Whether a replay falls in a skill's scope (projects by `*` glob, case aside; task classes exactly). */
export function inScope(scope: SkillScope, replay: { project: string, taskClass: string }): boolean {
  const project = !scope.projects?.length || scope.projects.some(p => new RegExp(`^${p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(replay.project))
  const taskClass = !scope.taskClasses?.length || (scope.taskClasses as readonly string[]).includes(replay.taskClass)
  return project && taskClass
}

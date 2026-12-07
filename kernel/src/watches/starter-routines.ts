/**
 * The `then` routines of the starter pack: `on-watch` routines that run as one
 * standing-order Ticket per incident, at most the watch's `then.maxPerWeek`. The probe's output
 * reaches the Ticket only as a quoted data block (`then.ts`), never as part of this scope.
 */

export type ThenKind = 'fix-red-suite' | 'explain-red-ci' | 'bump-vulnerable'

export interface RoutineFile {
  readonly id: string
  readonly text: string
}

/** How often a starter watch may start its routine: once a week keeps a stuck failure cheap. */
export const STARTER_MAX_PER_WEEK = 1

export function thenRoutine(site: string, kind: ThenKind, check: string | null): RoutineFile {
  const id = `${site}-${kind}`
  const spec = SPECS[kind](site, check)
  const lines = [
    '---', `id: ${id}`, `title: ${JSON.stringify(spec.title)}`, 'timing: { kind: on-watch }', 'deliverTo: { person: owner, severity: next }',
    `scope: ${JSON.stringify(spec.scope)}`, `class: ${spec.class}`, `criteria: ${JSON.stringify(spec.criteria)}`,
    ...spec.allowed ? [`allowed: ${JSON.stringify(spec.allowed)}`] : [], 'budget: { minutes: 45 }', '---', spec.body, '',
  ]
  return { id, text: lines.join('\n') }
}

interface Spec { title: string, scope: string, class: 'quick' | 'task', criteria: string[], allowed?: string[], body: string }

const SPECS: Record<ThenKind, (site: string, check: string | null) => Spec> = {
  'fix-red-suite': site => ({
    title: `${site}: fix the red suite`,
    scope: `The suite of ${site} went red. Find the failing test or check, find its cause, and fix it on a branch. Do not change the default branch.`,
    class: 'task',
    criteria: ['The failing test or check is named with its cause', 'The fix is on a branch, not the default branch'],
    body: 'Starter routine. Read the probe output first: it names what failed. Prefer the smallest fix; if the test itself is wrong, say so instead of weakening it.',
  }),
  'explain-red-ci': site => ({
    title: `${site}: explain the red CI`,
    scope: `The CI checks of ${site} went red. Read which checks failed and summarise the likely cause of each. Change no file.`,
    class: 'quick',
    criteria: ['Each failing check is named with its likely cause', 'No file is changed'],
    allowed: ['api.github.com', 'github.com'],
    body: 'Starter routine. The probe output lists the failing checks and their links. Read only; no writes, no comments.',
  }),
  'bump-vulnerable': (site, check) => ({
    title: `${site}: update vulnerable dependencies`,
    scope: `The dependency audit of ${site} reports high or critical advisories. Update the affected dependencies with the lockfile, on a branch.`,
    class: 'task',
    criteria: ['The audit reports no high or critical advisory', ...check ? [`\`${check}\` exits 0`] : []],
    allowed: ['registry.npmjs.org'],
    body: 'Starter routine. Read the audit output first. Prefer the smallest version change that clears the advisory; name any that cannot be cleared.',
  }),
}

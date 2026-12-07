import type { CheckInput, CodeRun } from '@daemon/contract'

/**
 * The checker's prompt: separate, skeptical, narrow. It sees the contract, the
 * requester's criteria, the code runs of the executable criteria, the task titles with the
 * workers' claimed evidence, and the list of changes; never a worker transcript or progress log.
 */

const clip = (text: string, max: number) => (text.length <= max ? text : `…${text.slice(-max)}`)

export function checkerPrompt(input: CheckInput, code: readonly CodeRun[], changes: string, brief = ''): string {
  const requester = input.requesterCriteria.map((c, i) => `${i}. ${c.text}${c.quote === null ? ' (assumed)' : ` (the requester said: "${c.quote}")`}`)
  const criteria = input.contract.body.criteria.map(c => `- ${c.id}: ${c.text} [${c.check.kind === 'command' ? `command: ${c.check.command}; passes on exit ${c.check.expectExit}${c.check.expectOutput === undefined ? '' : ` with output containing "${c.check.expectOutput}"`}` : `rubric: ${c.check.rubric}`}] covers ${c.covers.length === 0 ? 'nothing' : c.covers.join(', ')}`)
  const head = [
    `You are the checker for "${input.title}". You did not do this work. Your job is to find reasons it does NOT meet its contract.`,
    'Do not change anything: do not edit, create or delete files, and do not commit. Read files and run read-only commands only.',
    '',
    'Scope the work was done under:',
    input.scope,
    '',
    'The requester\'s criteria (numbered from 0):',
    ...requester,
    '',
    `Contract (revision ${input.contract.rev}):`,
    ...criteria,
    '',
    `Criteria to judge: ${input.contract.body.criteria.map(c => c.id).join(', ')}`,
    '',
    ...brief ? [brief, ''] : [],
  ]
  if (input.kind === 'signoff') {
    return [
      ...head,
      'This contract was proposed by the planner before any building. Review it, not the work: nothing is built yet, and that is',
      'expected. Never fail a criterion because the files it would check do not exist yet.',
      'For each criterion: "pass" if its check is a fair, runnable and hard-to-game test of what the requester asked; "fail" with what to change otherwise.',
      'Every requester criterion must be covered by at least one contract criterion. Prefer command checks; a rubric must be something you could judge by reading files.',
      'Planned tasks:',
      ...input.tasks.length === 0 ? ['(none)'] : input.tasks.map(t => `- ${t.taskId}: ${t.title}`),
      '',
      'End with checker_verdict, one item per criterion. No reproduction is needed for a sign-off.',
    ].join('\n')
  }
  return [
    ...head,
    'Code already ran each command criterion in the working folder; code decides those, and you cannot pass one whose run failed:',
    ...code.length === 0 ? ['(no command criteria)'] : code.map(r => `- ${r.criterion}: \`${r.command}\` → ${r.timedOut ? 'timed out' : `exit ${r.exitCode}`}\n  output: ${clip(r.output.trim(), 1500) || '(empty)'}`),
    'Those runs happened outside your session. Your own shell is sandboxed and may refuse a command that starts child processes',
    '(for example `node --test` failing with spawn EPERM): that is your sandbox, not the work. Never fail a criterion because your',
    'own run was refused; judge it from the code run above and by reading the files (are the tests real, do they check the claim?).',
    '',
    'Tasks with the workers\' claimed evidence (claims, not proof):',
    ...input.tasks.map(t => `- ${t.taskId}: ${t.title}${t.evidence.length === 0 ? ' (no evidence)' : `: ${t.evidence.map(e => clip(e, 300)).join(' | ')}`}`),
    '',
    'Changes since the campaign started:',
    clip(changes.trim(), 4000) || '(none)',
    '',
    'Judge every criterion. For rubric criteria, inspect the files yourself. A "pass" needs a reproduction: a command and a',
    'short piece of its output that shows the criterion holds; code re-runs it, and a pass that does not reproduce is a fail.',
    'End with checker_verdict, one item per criterion.',
  ].join('\n')
}

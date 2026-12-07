import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Harness changes only as PRs: when a mutation finds that a failure lies in daemon
 * itself, the proposal becomes a branch `evolve/<id>` in the daemon repository, one commit on the
 * current HEAD adding `proposals/evolve-<id>.md` (the PR description). It is written with git's
 * plumbing through a private index, so the owner's checkout, index and working files are never
 * touched, and nothing is pushed: a person reads the branch, writes the code, and opens the PR.
 */
export function draftHarnessBranch(input: { repo: string, id: string, title: string, body: string, at: Date }): string {
  if (!existsSync(join(input.repo, '.git'))) throw new Error(`${input.repo} is not a git repository`)
  const branch = `evolve/${input.id}`
  const scratch = mkdtempSync(join(tmpdir(), 'daemon-evolve-'))
  const env = {
    ...process.env, GIT_INDEX_FILE: join(scratch, 'index'),
    GIT_AUTHOR_NAME: 'daemon evolve', GIT_AUTHOR_EMAIL: 'evolve@daemon.local', GIT_COMMITTER_NAME: 'daemon evolve', GIT_COMMITTER_EMAIL: 'evolve@daemon.local',
    GIT_AUTHOR_DATE: input.at.toISOString(), GIT_COMMITTER_DATE: input.at.toISOString(),
  }
  const git = (args: string[], stdin?: string) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: input.repo, env, input: stdin, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }).toString().trim()
  try {
    if (git(['branch', '--list', branch]) !== '') throw new Error(`branch ${branch} already exists`)
    const head = git(['rev-parse', 'HEAD'])
    git(['read-tree', head])
    const blob = git(['hash-object', '-w', '--stdin'], input.body)
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},proposals/evolve-${input.id}.md`])
    const tree = git(['write-tree'])
    const commit = git(['commit-tree', tree, '-p', head, '-m', `Evolve proposal: ${input.title}\n\nDrafted by daemon's Evolve search for a person to review; see proposals/evolve-${input.id}.md.`])
    git(['update-ref', `refs/heads/${branch}`, commit, ''])
    return branch
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** The proposal file: a PR description a person can paste. */
export function proposalText(input: { title: string, problem: string, proposal: string, skill: string, failures: readonly string[] }): string {
  return [
    `# ${input.title}`,
    '',
    `Proposed by daemon's Evolve search while revising the skill \`${input.skill}\`. Nothing here was applied; a person decides.`,
    '',
    '## Problem',
    '',
    input.problem.trim(),
    '',
    '## Proposed change',
    '',
    input.proposal.trim(),
    '',
    ...input.failures.length > 0 ? ['## Failing replays it rests on', '', ...input.failures.map(f => `- ${f}`), ''] : [],
  ].join('\n')
}

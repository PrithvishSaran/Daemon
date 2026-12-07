import { execFileSync } from 'node:child_process'
import { resultBranch } from '@daemon/contract'

/**
 * The owner's side of a copy-mode result on this machine: the host, acting as the owner,
 * fetches the work folder's HEAD into the owner's repository as branch `daemon/<id>`, their checkout
 * untouched. The work folder itself is made and committed by the hands daemon (`work-prepare`,
 * `work-commit`). On a remote site nothing acts as the owner at the brain's request:
 * the owner pulls the result there.
 */
export function fetchResult(attached: string, work: string, ticketId: string): string {
  const branch = resultBranch(ticketId)
  execFileSync('git', ['-c', 'core.autocrlf=false', 'fetch', '--quiet', '--no-tags', work, `+HEAD:refs/heads/${branch}`], { cwd: attached, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  return `branch ${branch} in ${attached}`
}

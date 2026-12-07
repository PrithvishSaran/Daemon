import type { Measured } from './probes.ts'

/**
 * The `github-checks` probe: read-only, with the GitHub platform's token. A branch
 * head's state combines commit statuses (the old API) and check runs (GitHub Actions); the status
 * API alone answers `pending` with no statuses for an Actions-only repository. The failing checks'
 * names and links are the output, so a `then` routine can read which job failed. Checks still
 * running are `unknown`, not a failure.
 */

type State = 'success' | 'pending' | 'failure'

interface StatusBody { state?: string, statuses?: Array<{ context?: string, state?: string, target_url?: string | null }> }
interface RunsBody { check_runs?: Array<{ name?: string, status?: string, conclusion?: string | null, html_url?: string | null }> }

const PASSING = new Set(['success', 'neutral', 'skipped'])

export async function githubChecks(repo: string, branch: string, token: string, fetcher: typeof fetch = fetch): Promise<Measured> {
  const base = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`
  const get = (path: string) => fetcher(`${base}/${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'daemon-watch' }, signal: AbortSignal.timeout(15_000),
  })
  const [statusRes, runsRes] = await Promise.all([get('status'), get('check-runs?per_page=100')])
  if (!statusRes.ok) return { unknown: `GitHub answered ${statusRes.status}` }
  const status = await statusRes.json() as StatusBody
  const runs = runsRes.ok ? (await runsRes.json() as RunsBody).check_runs ?? [] : []
  const states: State[] = []
  const failing: string[] = []
  for (const s of status.statuses ?? []) {
    const state: State = s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' : 'failure'
    states.push(state)
    if (state === 'failure') failing.push(`${s.context ?? 'status'}: ${s.state ?? '?'} ${s.target_url ?? ''}`.trim())
  }
  for (const r of runs) {
    const state: State = r.status !== 'completed' ? 'pending' : PASSING.has(r.conclusion ?? '') ? 'success' : 'failure'
    states.push(state)
    if (state === 'failure') failing.push(`${r.name ?? 'check'}: ${r.conclusion ?? '?'} ${r.html_url ?? ''}`.trim())
  }
  if (states.length === 0) return { unknown: `no checks reported on ${branch}` }
  // Still running and nothing failed yet: not judged, so a long CI run never opens an incident.
  if (!states.includes('failure') && states.includes('pending')) return { unknown: `checks on ${branch} are still running` }
  const state: State = states.includes('failure') ? 'failure' : 'success'
  return { value: { state, checks: states.length, failing: failing.length }, ...failing.length > 0 ? { output: failing.join('\n').slice(-4096) } : {} }
}

import type { Endpoints } from '@daemon/site-probes'
import type { Fact } from '../sites/facts.ts'
import { STARTER_MAX_PER_WEEK, type ThenKind, thenRoutine } from './starter-routines.ts'

/**
 * The starter pack: ready-made watch and routine files for a site, offered at adoption
 * (or from setup) only when they fit what was measured. Once applied each is an ordinary file the
 * owner can edit or delete. `ci` needs a GitHub remote and the GitHub platform connected; `cert` and
 * `up` need a public https URL the site declares (`endpoints.ts`).
 */

export interface StarterFile {
  readonly kind: 'watch' | 'routine'
  readonly id: string
  readonly text: string
}

export interface StarterInput {
  readonly endpoints: Endpoints
  readonly githubConnected: boolean
}

export function starterFor(site: string, facts: readonly Fact[], input: StarterInput = { endpoints: { github: null, url: null }, githubConnected: false }): StarterFile[] {
  const layout = facts.find(f => f.kind === 'layout')?.value as { vcs?: string | null, packageManager?: string | null } | undefined
  const commands = facts.filter(f => f.kind === 'command')
  const check = commands.find(c => c.value.purpose === 'check') ?? commands.find(c => c.value.purpose === 'test')
  const files: StarterFile[] = []
  const watch = (kind: string, title: string, body: string[], note: string, then?: ThenKind) => {
    if (then !== undefined) {
      const routine = thenRoutine(site, then, check?.key ?? null)
      files.push({ kind: 'routine', ...routine })
      body = [...body, `then: { routine: ${routine.id}, maxPerWeek: ${STARTER_MAX_PER_WEEK} }`]
    }
    files.push({ kind: 'watch', id: `${site}-${kind}`, text: ['---', `id: ${site}-${kind}`, `title: ${JSON.stringify(title)}`, `site: ${site}`, ...body, '---', note, ''].join('\n') })
  }
  if (check) {
    watch('suite', `${site}: ${String(check.value.purpose)} command`, [
      'timing: { kind: daily, at: "07:00" }', `probe: { kind: command, run: ${JSON.stringify(check.key)}, timeoutSeconds: 600 }`, 'expect: { exit: 0 }', 'deliver: { severity: digest }',
    ], `Starter watch: the site's ${String(check.value.purpose)} command passes.`, 'fix-red-suite')
  }
  const gh = input.endpoints.github
  if (gh !== null && input.githubConnected) {
    watch('ci', `${site}: CI on ${gh.branch}`, [
      'timing: { kind: every, minutes: 30 }', `probe: { kind: github-checks, repo: ${gh.repo}, branch: ${JSON.stringify(gh.branch)} }`, 'expect: { state: success }', 'deliver: { severity: next }',
    ], `Starter watch: the checks on ${gh.repo} ${gh.branch} are green.`, 'explain-red-ci')
  }
  if (layout?.packageManager === 'pnpm' || layout?.packageManager === 'npm') {
    watch('deps', `${site}: dependency advisories`, [
      'timing: { kind: weekly, days: [mon], at: "09:00" }', 'probe: { kind: deps }', 'expect: { high: 0, critical: 0 }', 'deliver: { severity: digest }',
    ], 'Starter watch: no high or critical advisories in the dependencies.', 'bump-vulnerable')
  }
  if (layout?.vcs === 'git') {
    watch('uncommitted', `${site}: uncommitted changes`, [
      'timing: { kind: daily, at: "18:00" }', 'probe: { kind: git, check: uncommitted-age }', 'expect: { maxDays: 3 }', 'deliver: { severity: digest }',
    ], 'Starter watch: no uncommitted change older than 3 days.')
    watch('unpushed', `${site}: unpushed commits`, [
      'timing: { kind: daily, at: "18:05" }', 'probe: { kind: git, check: unpushed-age }', 'expect: { maxDays: 3 }', 'deliver: { severity: digest }',
    ], 'Starter watch: no unpushed commit older than 3 days.')
  }
  watch('disk', `${site}: free disk space`, [
    'timing: { kind: every, minutes: 60 }', 'probe: { kind: disk }', 'expect: { minGb: 10 }', 'deliver: { severity: next }',
  ], 'Starter watch: at least 10 GB free on the drive of this site.')
  const url = input.endpoints.url
  if (url !== null) {
    const host = new URL(url).hostname
    watch('cert', `${site}: certificate of ${host}`, [
      'timing: { kind: daily, at: "08:00" }', `probe: { kind: tls, host: ${host} }`, 'expect: { minDays: 14 }', 'deliver: { severity: next }',
    ], `Starter watch: at least 14 days left on the certificate of ${host}.`)
    watch('up', `${site}: ${host} answers`, [
      'timing: { kind: every, minutes: 5 }', `probe: { kind: http, url: ${JSON.stringify(url)}, method: GET, timeoutSeconds: 15 }`, 'expect: { status: 200, maxMs: 5000 }', 'deliver: { severity: next }',
    ], `Starter watch: ${url} answers 200 within 5 seconds.`)
  }
  return files
}

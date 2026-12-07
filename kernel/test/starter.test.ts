import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { compileRoutine } from '../src/routines/compile.ts'
import type { Fact } from '../src/sites/facts.ts'
import { measureEndpoints } from '@daemon/site-probes'
import { compileWatch } from '../src/watches/compile.ts'
import { githubChecks } from '../src/watches/github.ts'
import { textScan } from '../src/learner/g1.ts'
import { starterFor } from '../src/watches/starter.ts'

function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'daemon-starter-')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

const fact = (kind: Fact['kind'], key: string, value: Record<string, unknown>): Fact => ({
  factId: key, siteId: 's', kind, key, value, source: 'probe', seen: 1, observedAt: 'x', verifiedAt: null, expiresAt: null,
})
const FACTS = [fact('layout', 'layout', { vcs: 'git', packageManager: 'pnpm' }), fact('command', 'pnpm run check', { purpose: 'check' })]
const ENDPOINTS = { github: { repo: 'eli/shop', branch: 'main' }, url: 'https://shop.example.org/' }

describe('the starter pack', () => {
  it('offers ci with a GitHub remote and the platform connected, cert and up with a declared URL, each then routine beside its watch', () => {
    const files = starterFor('shop', FACTS, { endpoints: ENDPOINTS, githubConnected: true })
    expect(files.map(f => `${f.kind}:${f.id}`)).toEqual([
      'routine:shop-fix-red-suite', 'watch:shop-suite', 'routine:shop-explain-red-ci', 'watch:shop-ci', 'routine:shop-bump-vulnerable', 'watch:shop-deps',
      'watch:shop-uncommitted', 'watch:shop-unpushed', 'watch:shop-disk', 'watch:shop-cert', 'watch:shop-up',
    ])
    const watch = (id: string) => compileWatch(`${id}.md`, files.find(f => f.id === id)!.text, 5).spec
    expect(watch('shop-ci')).toMatchObject({ probe: { kind: 'github-checks', repo: 'eli/shop', branch: 'main' }, timing: { kind: 'every', minutes: 30 }, deliver: { severity: 'next' }, then: { routine: 'shop-explain-red-ci', maxPerWeek: 1 } })
    expect(watch('shop-cert')).toMatchObject({ probe: { kind: 'tls', host: 'shop.example.org', port: 443 }, expect: { minDays: 14 }, deliver: { severity: 'next' } })
    expect(watch('shop-up')).toMatchObject({ probe: { kind: 'http', url: 'https://shop.example.org/', method: 'GET' }, expect: { status: 200, maxMs: 5000 }, failAfter: 2 })
    expect(watch('shop-suite').then).toEqual({ routine: 'shop-fix-red-suite', maxPerWeek: 1 })
    for (const f of files.filter(f => f.kind === 'routine')) {
      const { spec } = compileRoutine(`${f.id}.md`, f.text)
      expect(spec.timing).toEqual({ kind: 'on-watch' })
      expect(textScan(f.text)).toBeNull()
    }
    expect(compileRoutine('shop-bump-vulnerable.md', files[4]!.text).spec.criteria).toContain('`pnpm run check` exits 0')
    expect(compileRoutine('shop-explain-red-ci.md', files[2]!.text).spec).toMatchObject({ class: 'quick', allowed: ['api.github.com', 'github.com'] })
  })

  it('offers no ci without the GitHub platform, and no cert or up without a declared URL', () => {
    const ids = starterFor('shop', FACTS, { endpoints: { github: ENDPOINTS.github, url: null }, githubConnected: false }).map(f => f.id)
    expect(ids).not.toContain('shop-ci')
    expect(ids).not.toContain('shop-cert')
    expect(ids).not.toContain('shop-up')
  })
})

describe('site endpoints, read from files', () => {
  it('reads a github.com origin and its default branch, and an https homepage', () => {
    const dir = scratch()
    mkdirSync(join(dir, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(join(dir, '.git', 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:eli/shop.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    writeFileSync(join(dir, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/trunk\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ homepage: 'https://shop.example.org/app' }))
    expect(measureEndpoints(dir)).toEqual({ github: { repo: 'eli/shop', branch: 'trunk' }, url: 'https://shop.example.org/app' })
  })

  it('finds main in packed refs, a CNAME, and refuses other hosts and loopback homepages', () => {
    const dir = scratch()
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(join(dir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/eli/site\n')
    writeFileSync(join(dir, '.git', 'packed-refs'), '# pack-refs\nabc refs/remotes/origin/main\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ homepage: 'https://localhost:3000' }))
    writeFileSync(join(dir, 'CNAME'), 'docs.example.org\n')
    expect(measureEndpoints(dir)).toEqual({ github: { repo: 'eli/site', branch: 'main' }, url: 'https://docs.example.org/' })
    writeFileSync(join(dir, '.git', 'config'), '[remote "origin"]\n\turl = https://gitlab.com/eli/site.git\n')
    expect(measureEndpoints(dir).github).toBeNull()
    expect(measureEndpoints(scratch())).toEqual({ github: null, url: null })
  })
})

describe('the github-checks probe', () => {
  const fake = (status: unknown, runs: unknown, code = 200): typeof fetch => (async (url: string | URL | Request) =>
    new Response(JSON.stringify(String(url).includes('check-runs') ? runs : status), { status: code })) as typeof fetch

  it('combines statuses and Actions check runs; the failing ones are the output', async () => {
    const measured = await githubChecks('eli/shop', 'main', 't', fake(
      { state: 'pending', statuses: [] },
      { check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }, { name: 'test', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/eli/shop/runs/1' }] },
    ))
    expect(measured).toEqual({ value: { state: 'failure', checks: 2, failing: 1 }, output: 'test: failure https://github.com/eli/shop/runs/1' })
    expect(await githubChecks('eli/shop', 'main', 't', fake({ statuses: [{ context: 'ci/legacy', state: 'success' }] }, { check_runs: [{ name: 'lint', status: 'completed', conclusion: 'skipped' }] })))
      .toEqual({ value: { state: 'success', checks: 2, failing: 0 } })
  })

  it('checks still running, none at all, or an error answer are unknown', async () => {
    expect(await githubChecks('eli/shop', 'main', 't', fake({ statuses: [] }, { check_runs: [{ name: 'test', status: 'in_progress', conclusion: null }] })))
      .toEqual({ unknown: 'checks on main are still running' })
    expect(await githubChecks('eli/shop', 'main', 't', fake({ statuses: [] }, { check_runs: [] }))).toEqual({ unknown: 'no checks reported on main' })
    expect(await githubChecks('eli/shop', 'main', 't', fake({}, {}, 404))).toEqual({ unknown: 'GitHub answered 404' })
  })
})

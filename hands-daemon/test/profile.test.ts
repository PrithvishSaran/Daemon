import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { BATON_PACKAGE, HANDS_PROFILE, handsAddons, handsPatchText, installHandsProfile } from '../src/profile.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the hands profile', () => {
  it('routes the model only to the broker, roots the sandbox at the worktree and never escalates', () => {
    const rows = parse(handsPatchText().replaceAll(/!!js /g, '')) as Array<{ id: string, config: Record<string, unknown> }>
    const byId = Object.fromEntries(rows.map(r => [r.id, r.config]))
    expect(byId['llm-pi-ai']).toMatchObject({ providers: { 'openai-codex': { baseURL: 'process.env.DAEMON_BROKER_URL', transport: 'sse', apiKeyEnv: 'DAEMON_HANDS_TOKEN' } } })
    expect(byId['sandbox-policy']).toEqual({ mode: 'workspace-write', workspaceRoot: 'process.env.DAEMON_WORKTREE' })
    expect(byId.approval).toEqual({ policy: 'never' })
    expect(byId['workflow-ptc']).toEqual({ provider: 'spawn', maxConcurrentAgents: 6, maxTotalAgents: 100 })
    expect(byId['compaction-basic']).toEqual({ thresholdRatio: 0.8, retainRatio: 0.16, modelPolicies: [{ provider: 'openai-codex', model: 'gpt-6.1-terra', thresholdRatio: 0.85 }] })
  })

  it('reaches the browser through the broker with the leg\'s placeholder, and only inside a leg', () => {
    const text = handsPatchText()
    expect(text).toContain("name: '@deepseek-ai/dsh-mcp-client'")
    expect(text).toContain(`disabled: !!js "!process.env.DAEMON_BROKER_URL"`)
    expect(text).toContain(`url: !!js "(process.env.DAEMON_BROKER_URL ?? '') + '/browser/mcp'"`)
    expect(text).toContain(`authorization: !!js "'Bearer ' + (process.env.DAEMON_HANDS_TOKEN ?? '')"`)
  })

  it('creates the profile once from the acp template and keeps its managed patch current', () => {
    const root = mkdtempSync(join(tmpdir(), 'daemon-hands-profile-'))
    roots.push(root)
    const calls: string[][] = []
    const dir = join(root, 'profiles', HANDS_PROFILE)
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app']
    const writeManifest = () => writeFileSync(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles } } }))
    const runDsh = (args: readonly string[], home: string) => {
      calls.push([...args])
      expect(home).toBe(root)
      mkdirSync(dir, { recursive: true })
      if (args[0] === 'plugin') bundles.push(BATON_PACKAGE)
      writeManifest()
    }
    expect(installHandsProfile(root, runDsh, 'C:\\deepseek\\daemon\\packages\\hands-baton', [])).toHaveLength(3)
    expect(calls).toEqual([
      ['--profile', HANDS_PROFILE, '--from-default-profile', 'acp', '--dump-config'],
      ['plugin', '--profile', HANDS_PROFILE, 'add', 'link:C:/deepseek/daemon/packages/hands-baton'],
    ])
    const patch = join(root, 'profiles', HANDS_PROFILE, 'cordis.patch.yml')
    expect(readFileSync(patch, 'utf8')).toBe(handsPatchText())
    expect(installHandsProfile(root, runDsh, 'x', [])).toEqual([])
    writeFileSync(patch, '[]')
    expect(installHandsProfile(root, runDsh, 'x', [])).toEqual([`wrote ${patch}`])
    expect(existsSync(patch)).toBe(true)
  })
})

describe('the hands profile\'s add-ons', () => {
  it('adds the Office add-on once, beside the baton, and never again after the owner removes it', () => {
    const root = mkdtempSync(join(tmpdir(), 'daemon-hands-addons-'))
    roots.push(root)
    const dir = join(root, 'profiles', HANDS_PROFILE)
    const added: string[] = []
    const runDsh = (args: readonly string[]) => {
      mkdirSync(dir, { recursive: true })
      if (args[0] === 'plugin') added.push(args[4]!)
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', BATON_PACKAGE] } } }))
    }
    const office = [{ package: '@daemon/office', dir: 'C:/daemon/packages/office' }]
    expect(installHandsProfile(root, runDsh, 'C:/daemon/packages/hands-baton', office)).toContain(`added the @daemon/office add-on to ${dir}`)
    expect(added).toEqual(['link:C:/daemon/packages/office'])
    expect(installHandsProfile(root, runDsh, 'x', office)).toEqual([])
    expect(added).toHaveLength(1)
  })

  it('offers the Office add-on to workers when daemon has it', () => {
    expect(handsAddons(join(import.meta.dirname, '..', '..', 'packages', 'hands-baton'))).toEqual([{ package: '@daemon/office', dir: join(import.meta.dirname, '..', '..', 'packages', 'office') }])
  })
})

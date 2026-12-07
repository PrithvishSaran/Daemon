import { readFileSync } from 'node:fs'
import { HIDDEN_PRESETS, PRESETS } from '@daemon/presets/catalog'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

/** The bundle's preset rows, as the cordis loader reads them (`!!js` expressions kept as text). */
interface Row { id?: string, name?: string, disabled?: unknown, config?: Record<string, unknown>, insert?: Row[] }
interface Plugin { id: string, name: string, disabled?: unknown, config?: Record<string, unknown> }
interface Preset { id: string, name: string, description: string, order: number, plugins: Plugin[] }

const rows = parse(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'), {
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (text: string) => `!!js ${text}` }],
}) as Row[]
const presets: Preset[] = rows.flatMap(r => r.insert ?? []).filter(r => r.name === '@deepseek-ai/dsh-agent-preset').map(r => r.config as unknown as Preset)
const preset = (id: string) => presets.find(p => p.id === id)!
const flat = (plugins: Plugin[]): Plugin[] => plugins.flatMap(p => Array.isArray(p.config) ? [p, ...flat(p.config as Plugin[])] : [p])
const names = (id: string) => flat(preset(id).plugins).map(p => p.name)
const plugin = (id: string, name: string) => flat(preset(id).plugins).find(p => p.name === name)

describe('daemon\'s presets in the bundle', () => {
  it('are the catalog\'s, in its order, and every other preset row is hidden from the picker', () => {
    const pickable = presets.filter(p => !HIDDEN_PRESETS.has(p.id)).toSorted((a, b) => a.order - b.order)
    expect(pickable.map(p => ({ id: p.id, name: p.name, description: p.description }))).toEqual(PRESETS.map(p => ({ id: p.id, name: p.name, description: p.description })))
    expect(pickable.map(p => p.order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(rows.find(r => r.id === 'agent-preset-registry')?.config).toEqual({ default: 'daemon' })
    for (const p of presets.filter(p => HIDDEN_PRESETS.has(p.id))) expect(p.id).toMatch(/^daemon-(desk|router|memory|memory-ask|reflect)$/)
  })

  it('every chat and every long-lived lane brings its own compaction (dsh web-app turns the host\'s off)', () => {
    for (const id of [...PRESETS.map(p => p.id), 'daemon-desk', 'daemon-router']) {
      expect(names(id), id).toContain('@deepseek-ai/dsh-compaction-basic')
    }
  })

  it('every pickable preset has the browser and knows the machine; the Desk knows the machine', () => {
    for (const p of PRESETS) expect(names(p.id), p.id).toEqual(expect.arrayContaining(['@daemon/browser/tools', '@daemon/resources/plugin']))
    expect(names('daemon-desk')).toContain('@daemon/resources/plugin')
    expect(names('daemon-desk')).not.toContain('@daemon/browser/tools')
    const inserted = rows.flatMap(r => r.insert ?? []).map(r => r.name)
    expect(inserted).toEqual(expect.arrayContaining(['@daemon/browser', '@daemon/models/plugin']))
  })

  it('leaves Office to its own add-on bundle, which gives tools to the console presets only', () => {
    const everywhere = [...rows.flatMap(r => r.insert ?? []).map(r => r.name), ...presets.flatMap(p => flat(p.plugins).map(x => x.name))]
    expect(everywhere).not.toContain('@daemon/office/plugin')
    const addonRows = (pkg: string) => (parse(readFileSync(new URL(`../../${pkg}/cordis.patch.yml`, import.meta.url), 'utf8')) as Row[]).flatMap(r => r.insert ?? [])
    expect(addonRows('office')).toEqual([{ id: 'daemon-office', name: '@daemon/office/plugin', config: { presets: ['daemon', 'daemon-ops'] } }])
    for (const pkg of ['office']) {
      const manifest = JSON.parse(readFileSync(new URL(`../../${pkg}/package.json`, import.meta.url), 'utf8'))
      expect(manifest.dsh.bundle, pkg).toEqual({ patch: './cordis.patch.yml', platforms: ['linux', 'win32', 'darwin'] })
      expect(manifest.files, pkg).toContain('cordis.patch.yml')
    }
  })

  it('each pickable preset knows itself through the preset guide', () => {
    for (const p of PRESETS) expect(plugin(p.id, '@daemon/presets/guide')?.config, p.id).toEqual({ preset: p.id })
  })

  it('every pickable preset draws OpenUI cards and only Chat teaches with them; Chat has the web and nothing that runs commands or touches files', () => {
    for (const p of PRESETS) expect(plugin(p.id, '@daemon/openui/tools')?.config, p.id).toEqual(p.id === 'daemon-chat' ? { teaching: true } : undefined)
    for (const id of ['daemon-desk', 'daemon-router']) expect(names(id), id).not.toContain('@daemon/openui/tools')
    const chat = names('daemon-chat')
    expect(chat).toContain('@deepseek-ai/dsh-tool-web')
    for (const heavy of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-subagent', '@daemon/console/tools']) {
      expect(chat, heavy).not.toContain(heavy)
    }
  })

  it('Review and Research read files but cannot write them; Research has no shell', () => {
    for (const id of ['daemon-review', 'daemon-research']) expect(plugin(id, '@deepseek-ai/dsh-tool-fs')?.config, id).toMatchObject({ write: false, edit: false, applyPatch: false })
    expect(names('daemon-research')).not.toContain('@deepseek-ai/dsh-tool-bash')
    expect(names('daemon-research')).toContain('@deepseek-ai/dsh-tool-web')
  })

  it('Code edits with apply_patch and delegates; Ops has daemon\'s routines and watches; neither schedules through dsh', () => {
    expect(plugin('daemon-code', '@deepseek-ai/dsh-tool-fs')?.config).toMatchObject({ applyPatch: true })
    expect(names('daemon-code')).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-subagent']))
    expect(names('daemon-ops')).toContain('@daemon/console/tools')
    for (const p of PRESETS) expect(names(p.id), p.id).not.toContain('@deepseek-ai/dsh-tool-schedule')
  })

  it('Batch, Terminal and Builder carry what dsh\'s ptc, minimal and cordis are for', () => {
    expect(names('daemon-batch')).toContain('@deepseek-ai/dsh-tool-executor-ptc')
    expect(names('daemon-terminal')).toEqual(expect.arrayContaining(['@deepseek-ai/dsh-terminal', '@deepseek-ai/dsh-tool-bash-persistent', '@deepseek-ai/dsh-tool-pwsh-persistent']))
    expect(names('daemon-terminal')).not.toContain('@deepseek-ai/dsh-tool-web')
    expect(plugin('daemon-terminal', '@deepseek-ai/dsh-persona')?.config).toMatchObject({ includeRuntimeContext: false })
    // A complete persona would drop every other section, the preset guide with it.
    for (const p of PRESETS) expect(plugin(p.id, '@deepseek-ai/dsh-persona')?.config?.complete, p.id).toBeUndefined()
    expect(names('daemon-builder')).toContain('@deepseek-ai/dsh-tool-cordis')
    expect(String(plugin('daemon-builder', '@deepseek-ai/dsh-skill-filesystem')?.config?.customSkillDirs)).toMatch(/^!!js .*'apps', 'cli', 'package\.json'.*catch \{ return \[\] \}/)
    for (const p of PRESETS) expect(flat(preset(p.id).plugins).find(x => x.name === '@deepseek-ai/dsh-plugin-market/tools')?.disabled ?? true, p.id).toBe(true)
  })

  it('runs workflows on daemon, Code and Builder, at a fixed width under dsh\'s 8 live subagents', () => {
    const engines = presets.flatMap(p => flat(p.plugins).filter(x => x.name === '@deepseek-ai/dsh-workflow-ptc' && x.disabled !== true).map(x => ({ preset: p.id, config: x.config })))
    const config = { provider: 'spawn', maxConcurrentAgents: 6, maxTotalAgents: 100 }
    expect(engines).toEqual(['daemon', 'daemon-code', 'daemon-builder'].map(preset => ({ preset, config })))
    for (const e of engines) {
      expect(plugin(e.preset, '@deepseek-ai/dsh-tool-workflow'), e.preset).toBeDefined()
      expect(plugin(e.preset, '@deepseek-ai/dsh-tool-workflow')?.disabled, e.preset).toBeUndefined()
    }
  })

  it('mounts the renderer and picker rows', () => {
    const hosts = rows.flatMap(r => r.insert ?? []).map(r => r.name)
    expect(hosts).toEqual(expect.arrayContaining(['@daemon/openui', '@daemon/presets', '@daemon/console']))
  })
})

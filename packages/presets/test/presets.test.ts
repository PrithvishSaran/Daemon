import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { capabilitiesText } from '../src/capabilities.ts'
import { HIDDEN_PRESETS, PRESETS, type Reach, presetInfo } from '../src/catalog.ts'
import { suggestPresetTool } from '../src/guide.ts'
import { apply as applyGuide } from '../src/guide-plugin.ts'
import { apply as applyHost, pickable } from '../src/plugin.ts'

const words = (text: string) => text.split(/\s+/).filter(Boolean).length
const routeLines = (text: string) => text.split('\n').filter(line => line.startsWith('- ') && line.includes(' → '))
/** Tools a capability line may name only when the preset mounts them. */
const TOOLS: Record<keyof Reach, readonly string[]> = {
  daemon: ['daemon_skill', 'daemon_work', 'daemon_status', 'daemon_routine_add', 'daemon_watch_add', 'daemon_settings_change', 'daemon_platform_change'],
  shell: ['the shell'],
  edit: ['shell and file tools'],
  web: ['web_search', 'web_fetch'],
  subagents: ['subagents'],
  workflow: ['`workflow`'],
  memory: ['memory_search'],
  plugins: ['plugin manager'],
  cards: ['show_ui'],
  skill: ['the `daemon` skill'],
  present: ['`present`'],
}

describe('the capability map', () => {
  it('says which preset this is, what it cannot do, and names the others', () => {
    const text = capabilitiesText(presetInfo('daemon-chat')!)
    expect(text).toContain('This chat is the Chat preset. It cannot run commands, read or change files')
    for (const p of PRESETS.filter(p => p.id !== 'daemon-chat')) expect(text).toContain(`${p.name}: ${p.short}`)
    expect(text).not.toContain('Chat: talk')
    expect(capabilitiesText(presetInfo('daemon')!)).not.toContain('It cannot')
  })

  it('gives every preset every capability, by its tool where the preset mounts it and by the preset to switch to otherwise', () => {
    const full = routeLines(capabilitiesText(presetInfo('daemon')!)).length
    expect(full).toBeGreaterThanOrEqual(13)
    for (const p of PRESETS) {
      const lines = routeLines(capabilitiesText(p))
      expect(lines, p.id).toHaveLength(full)
      for (const line of lines) {
        const elsewhere = /, on the (.+) preset\.$/.exec(line)
        if (elsewhere) {
          expect(PRESETS.some(o => o.name === elsewhere[1] && o.id !== p.id), `${p.id}: ${line}`).toBe(true)
          continue
        }
        for (const [flag, tools] of Object.entries(TOOLS) as Array<[keyof Reach, readonly string[]]>) {
          if (p.reach[flag]) continue
          for (const tool of tools) {
            const allowed = Object.entries(TOOLS).some(([other, names]) => p.reach[other as keyof Reach] && names.includes(tool))
            if (!allowed) expect(line, `${p.id} lacks ${flag}`).not.toContain(tool)
          }
        }
      }
    }
  })

  it('stays compact enough to send on every turn', () => {
    for (const p of PRESETS) expect(words(capabilitiesText(p)), p.id).toBeLessThanOrEqual(500)
  })

  it('suggest_preset offers only the other presets and checks its answer', async () => {
    const tool = suggestPresetTool(presetInfo('daemon-chat')!)
    const offered = (tool.parameters as { properties: { preset: { enum: string[] } } }).properties.preset.enum
    expect(offered).toEqual(['daemon', 'daemon-code', 'daemon-review', 'daemon-research', 'daemon-ops', 'daemon-batch', 'daemon-terminal', 'daemon-builder'])
    expect(await tool.execute({ preset: 'daemon-code', reason: ' Chat has no shell. ', task: ' Fix the failing build in web/. ' }))
      .toEqual({ preset: 'daemon-code', name: 'Code', reason: 'Chat has no shell.', task: 'Fix the failing build in web/.' })
    await expect(tool.execute({ preset: 'daemon-chat', reason: 'x', task: 'y' })).rejects.toThrow(/preset must be one of/)
    await expect(tool.execute({ preset: 'standard', reason: 'x', task: 'y' })).rejects.toThrow(/preset must be one of/)
    await expect(tool.execute({ preset: 'daemon-code', reason: '', task: 'y' })).rejects.toThrow(/reason and task/)
  })

  it('mounts the tool and the guide after the persona; an unknown preset fails loudly', () => {
    const tools: string[] = []
    const sections: Array<{ name: string, order: number, text: string }> = []
    const ctx = {
      tools: { register: (t: { name: string }) => { tools.push(t.name); return () => {} } },
      systemPrompt: { section: (s: { name: string, order: number, text: string }) => { sections.push(s); return () => {} }, getSectionOrder: () => 10200 },
    }
    applyGuide(ctx as never, { preset: 'daemon-review' })
    expect(tools).toEqual(['suggest_preset'])
    expect(sections.map(s => [s.name, s.order])).toEqual([['daemon-capabilities', 10210]])
    expect(sections[0]!.text).toBe(capabilitiesText(presetInfo('daemon-review')!))
    expect(() => applyGuide(ctx as never, { preset: 'nope' })).toThrow(/unknown preset "nope"/)
  })

  it('says learning is automatic in the background, never claims to have saved something, and names the explicit paths', () => {
    for (const p of PRESETS) {
      const text = capabilitiesText(p)
      expect(text).toContain('are learned in the background')
      expect(text).toContain('Never claim to have saved anything or ask them to repeat it for storage')
      expect(text).toContain('`/remember <their words>`')
      expect(text).toContain('`/teach <rule>`')
    }
  })

  it('points to memory_search where the preset mounts it, and never claims the chat cannot see memory there', () => {
    for (const p of PRESETS) {
      const memory = capabilitiesText(p).split('## Memory\n')[1]!.split('\n')[0]!
      if (p.reach.memory) {
        expect(memory, p.id).toContain('`memory_search` finds what they told daemon')
        expect(memory, p.id).not.toContain('cannot see')
      } else {
        expect(memory, p.id).toContain('this chat cannot see what daemon learned elsewhere')
        expect(memory, p.id).not.toContain('memory_search')
      }
    }
    expect(PRESETS.filter(p => p.reach.memory).map(p => p.id)).toEqual(['daemon', 'daemon-ops'])
  })

  it('takes each preset\'s reach from its row in the bundle, so the map names only tools the preset mounts', () => {
    const patch = readFileSync(new URL('../../bundle/cordis.patch.yml', import.meta.url), 'utf8')
    const mounted = (row: string, plugin: string) => new RegExp(`name: '${plugin.replace(/[/.]/g, '\\$&')}'(?!\\r?\\n\\s+disabled: true)`).test(row)
    for (const p of PRESETS) {
      const start = patch.search(new RegExp(`^        id: ${p.id}\\r?$`, 'm'))
      expect(start, p.id).toBeGreaterThan(-1)
      const next = patch.indexOf("name: '@deepseek-ai/dsh-agent-preset'", start)
      const row = patch.slice(start, next === -1 ? undefined : next)
      const fs = /name: '@deepseek-ai\/dsh-tool-fs'\r?\n((?:\s+.*\r?\n)*?)\s+- id:/.exec(row)
      expect({
        daemon: mounted(row, '@daemon/console/tools'),
        shell: ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-bash-persistent'].some(t => mounted(row, t)),
        edit: fs !== null && !/write: false/.test(fs[1]!),
        web: mounted(row, '@deepseek-ai/dsh-tool-web'),
        subagents: mounted(row, '@deepseek-ai/dsh-tool-subagent'),
        workflow: mounted(row, '@deepseek-ai/dsh-tool-workflow'),
        memory: mounted(row, '@daemon/memory/search-plugin'),
        plugins: mounted(row, '@deepseek-ai/dsh-plugin-manager/tools'),
        cards: mounted(row, '@daemon/openui/tools'),
        skill: mounted(row, '@deepseek-ai/dsh-tool-skill'),
        present: mounted(row, '@deepseek-ai/dsh-tool-present'),
      }, p.id).toEqual(p.reach)
    }
  })
})

describe('the picker roster', () => {
  it('keeps dsh\'s web presets and daemon\'s internal lanes out', () => {
    const roster = { presets: [...PRESETS.map(p => ({ id: p.id })), ...[...HIDDEN_PRESETS].map(id => ({ id }))] }
    expect(pickable(roster).presets.map(p => p.id)).toEqual(PRESETS.map(p => p.id))
  })

  it('wraps the registry\'s remote list while the row is up, and only that', async () => {
    class Registry {
      async remoteExportList() {
        return { presets: [{ id: 'daemon', isDefault: true }, { id: 'standard' }, { id: 'daemon-desk' }, { id: 'daemon-chat' }] }
      }

      async list() {
        return (await this.remoteExportList()).presets
      }

      async compositionInventory() {
        return [{ id: 'daemon', rows: [] }, { id: 'ptc', rows: [] }, { id: 'daemon-router', rows: [] }]
      }
    }
    const registry = new Registry()
    const disposers: Array<() => void> = []
    applyHost({ agentPresets: registry, effect: (fn: () => () => void) => disposers.push(fn()) } as never)
    expect(await registry.remoteExportList()).toEqual({ presets: [{ id: 'daemon', isDefault: true }, { id: 'daemon-chat' }] })
    expect(await registry.compositionInventory()).toEqual([{ id: 'daemon', rows: [] }])
    for (const dispose of disposers) dispose()
    expect((await registry.remoteExportList()).presets).toHaveLength(4)
    expect(await registry.compositionInventory()).toHaveLength(3)
  })
})

describe('the browser half', () => {
  it('registers the suggest_preset view, and knows every preset by name', () => {
    const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
    const names = JSON.parse(`{${/const NAMES = \{(.*)\}/.exec(source)![1]!.replace(/'/g, '"')}}`) as Record<string, string>
    expect(names).toEqual(Object.fromEntries(PRESETS.map(p => [p.id, p.name])))
    const registered: Array<{ name: string, key?: string, id?: string }> = []
    const definitions: Array<{ kind: string, match(event: unknown): unknown, start(c: unknown, m: { event: unknown }): unknown }> = []
    let loaded: { inject: string[], apply(ctx: unknown): void } | undefined
    const window = { __ModuleLoader__: { load: ({ factory }: { factory: (require: (id: string) => unknown) => typeof loaded }) => { loaded = factory(() => ({ createElement: () => null, useState() {}, Button: () => null })) } } }
    new Function('window', source)(window)
    expect(loaded!.inject).toEqual(['slots', 'sessions', 'uiConversation'])
    loaded!.apply({
      // Only the effect that needs no DOM: the stylesheet one writes to `document`.
      effect: (fn: () => unknown, label: string) => label.endsWith('suggestion nodes') ? fn() : undefined,
      uiConversation: { events: { register: (d: (typeof definitions)[number]) => { definitions.push(d); return () => {} } } },
      slots: { inject: (_name: string, fn: () => void) => fn(), register: (o: { name: string, key?: string, id?: string }) => registered.push({ name: o.name, ...o.key ? { key: o.key } : { id: o.id } }) },
    })
    expect(registered).toEqual([{ name: 'tool.call.toolview', key: 'suggest_preset' }, { name: 'conversation.chat.turnTail', id: '@daemon/presets' }])
    const call = { type: 'tool/call', data: { callId: 'c9', name: 'suggest_preset', arguments: JSON.stringify({ preset: 'daemon-code', reason: ' No shell here. ', task: 'Fix the tests.' }) } }
    expect(definitions[0]!.match(call)).toEqual({ id: 'c9', role: 'start' })
    expect(definitions[0]!.match({ type: 'tool/result', surfaceOp: 'append', data: { message: { source: { callId: 'other' } } } })).toBeNull()
    expect(definitions[0]!.start({}, { event: call })).toEqual({ callId: 'c9', preset: 'daemon-code', reason: 'No shell here.', task: 'Fix the tests.', ok: null })
  })
})

import { readFileSync } from 'node:fs'
import { type Server, createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { type Rgba, contrast, inkFor, over } from '../renderer/src/legibility-math.ts'
import { OPENUI_GUIDE, checkProgram } from '../src/check.ts'
import { RENDERER_PREFIX, serveRenderer } from '../src/plugin.ts'
import { CARDS_GUIDE, TEACHING_GUIDE } from '../src/teaching.ts'
import { apply as applyTools, showUiTool, uiGuideTool } from '../src/tools-plugin.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const GOOD = [
  'root = Col([title, note, $guests])',
  'title = Title("Dinner for friends")',
  'note = Text("Shopping for " + $guests + " guests")',
  '$guests = 4',
].join('\n')

describe('the openui-lang check behind show_ui', () => {
  it('passes a program the library draws', () => {
    expect(checkProgram('root = Col([Title("Hi"), Text("A short card")])')).toEqual({ statements: 1, problems: [] })
  })

  it('names what keeps a program from drawing', () => {
    // With no `root`, OpenUI draws the first statement (a warning), so that card is not refused.
    expect(checkProgram('card = Col([Title("Hi")])').problems).toEqual([])
    expect(checkProgram('Here is your plan for the day.').problems).toEqual(['nothing to draw: the program must define `root = Col(...)`'])
    expect(checkProgram('root = Col([title, missing])\ntitle = Title("Hi")').problems).toContain('missing is used but never defined')
    expect(checkProgram('root = Col([Title("Hi")])\nlost = Text("never shown")').problems)
      .toContain('lost is defined but nothing reachable from root uses it, so it would not show')
    expect(checkProgram('root = Col([Blink("Hi")])').problems.join('\n')).toMatch(/Blink/)
  })
})

describe('the show_ui tool', () => {
  it('reports a drawn card, and refuses a broken one with its problems', async () => {
    const tool = showUiTool()
    expect(Object.keys((tool.parameters as { properties: object }).properties)).toEqual(['title', 'program'])
    expect(await tool.execute({ title: ' Dinner ', program: GOOD })).toEqual({ shown: true, title: 'Dinner', statements: 4 })
    expect(tool.output.render({}, { title: 'Dinner', statements: 4 })[0]!.text).toContain('"Dinner" is on the user\'s screen')
    await expect(tool.execute({ title: 'x', program: '' })).rejects.toThrow(/program is empty/)
    await expect(tool.execute({ title: 'x', program: 'root = Col([nope])' })).rejects.toThrow(/The card was not drawn[\s\S]*- nope is used but never defined/)
  })

  function mount(config?: { teaching?: boolean }) {
    const tools: string[] = []
    const sections: Array<{ name: string, order: number, text: string }> = []
    applyTools({
      tools: { register: (t: { name: string }) => { tools.push(t.name); return () => {} } },
      systemPrompt: { section: (s: { name: string, order: number, text: string }) => { sections.push(s); return () => {} }, getSectionOrder: () => 5000 },
    } as never, config)
    return { tools, sections }
  }

  it('in Chat mounts the tool, then how to teach with cards and the openui-lang guide after the tool sections', () => {
    const { tools, sections } = mount({ teaching: true })
    expect(tools).toEqual(['show_ui'])
    expect(sections.map(s => [s.name, s.order])).toEqual([['daemon-chat-teaching', 5009], ['daemon-openui', 5010]])
    expect(sections[0]!.text).toMatch(/^# Teaching and explaining with cards\n/)
    expect(sections[1]!.text).toMatch(/^# openui-lang\n\nThe show_ui tool draws an interactive card/)
    expect(sections[1]!.text).toContain('## Component Signatures')
  })

  it('elsewhere keeps the guide out of the prompt: when a card helps, and ui_guide returns the guide', async () => {
    const { tools, sections } = mount()
    expect(tools).toEqual(['show_ui', 'ui_guide'])
    expect(sections.map(s => [s.name, s.order])).toEqual([['daemon-cards', 5010]])
    expect(sections[0]!.text).toBe(CARDS_GUIDE)
    expect(CARDS_GUIDE.length).toBeLessThan(OPENUI_GUIDE.length / 20)
    expect(showUiTool('tool').description).toContain('call ui_guide first')
    const guide = uiGuideTool()
    const value = await guide.execute({})
    expect(value).toEqual({ chars: OPENUI_GUIDE.length })
    expect(guide.output.render({}, value)[0]!.text).toBe(`# openui-lang\n\n${OPENUI_GUIDE}`)
  })

  it('teaches only with components and functions the library has', () => {
    const named = new Set(TEACHING_GUIDE.match(/\b(?:Slider|Chart|Svg|Math|Badge|Pressable|SegmentedControl|Table|Flashcard|Carousel|Checkbox|RadioGroup|Code|Celebration|Title|Text)\b/g))
    expect(named.size).toBeGreaterThan(10)
    for (const component of named) expect(OPENUI_GUIDE).toContain(`\n${component}(`)
    for (const fn of TEACHING_GUIDE.match(/@[A-Z][A-Za-z]+/g) ?? []) expect(OPENUI_GUIDE).toContain(`${fn}(`)
    for (const component of CARDS_GUIDE.match(/\b(?:Badge|Table|Chart|Checkbox)\b/g) ?? []) expect(OPENUI_GUIDE).toContain(`\n${component}(`)
    for (const fn of CARDS_GUIDE.match(/@[A-Z][A-Za-z]+/g) ?? []) expect(OPENUI_GUIDE).toContain(`${fn}(`)
  })

  it('is mounted by every pickable preset, with the teaching section in Chat alone', () => {
    const bundle = readFileSync(new URL('../../bundle/cordis.patch.yml', import.meta.url), 'utf8')
    // The top-level row (four spaces in) that each mount sits under, and whether it turns teaching on.
    const mounts = [...bundle.matchAll(/name: '@daemon\/openui\/tools'\n( {12}config:\n {14}teaching: true\n)?/g)].map(m => {
      const preset = bundle.lastIndexOf('\n    - id: ', m.index) + 1
      return [bundle.slice(preset + '    - id: '.length, bundle.indexOf('\n', preset)), m[1] !== undefined]
    })
    expect(mounts.filter(([, teaching]) => teaching)).toEqual([['daemon-chat-preset', true]])
    expect(mounts).toHaveLength(9)
  })
})

describe('the card legibility pass', () => {
  const white: Rgba = [255, 255, 255, 1]
  const chat: Rgba = [21, 21, 23, 1]
  const ink: Rgba = [250, 250, 250, 1]

  it('turns a label the colour of its fill readable, and leaves readable ones alone', () => {
    expect(inkFor(ink, ink)).toBe('dark')
    expect(inkFor([13, 13, 13, 1], [10, 10, 10, 1])).toBe('light')
    expect(inkFor(ink, chat)).toBeNull()
    // Muted ink (60%) on the chat surface still reads.
    expect(inkFor([250, 250, 250, 0.6], chat)).toBeNull()
    expect(inkFor([255, 255, 255, 1], [0, 166, 125, 1])).toBeNull()
  })

  it('judges translucent fills as painted', () => {
    expect(over([0, 0, 0, 0.5], white).map(Math.round)).toEqual([128, 128, 128, 1])
    expect(contrast(white, [0, 0, 0, 1])).toBeCloseTo(21, 5)
    expect(contrast(chat, chat)).toBe(1)
  })
})

async function serve(): Promise<string> {
  const server: Server = createServer((req, res) => serveRenderer(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise(resolve => server.close(() => resolve())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('the renderer route', () => {
  it('serves the built renderer, gzipped and revalidated by its hash, and nothing else', async () => {
    const base = await serve()
    const js = readFileSync(new URL('../lib/renderer.js', import.meta.url))
    const zipped = await get(`${base}${RENDERER_PREFIX}renderer.js`, { 'accept-encoding': 'gzip' })
    expect(zipped.status).toBe(200)
    expect(zipped.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(zipped.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(zipped.body).equals(js)).toBe(true)
    const etag = String(zipped.headers.etag)
    expect((await get(`${base}${RENDERER_PREFIX}renderer.js`, { 'if-none-match': etag })).status).toBe(304)
    const css = await get(`${base}${RENDERER_PREFIX}renderer.css`)
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(css.body.length).toBeGreaterThan(1000)
    expect((await get(`${base}${RENDERER_PREFIX}schema.json`)).status).toBe(404)
    expect((await get(`${base}${RENDERER_PREFIX}../src/plugin.ts`)).status).toBe(404)
    expect((await get(`${base}${RENDERER_PREFIX}renderer.js`, {}, 'POST')).status).toBe(404)
  })
})

interface CardDefinition {
  kind: string
  match(event: unknown): { id: string, role: string } | null
  start(context: unknown, match: { event: unknown }): Record<string, unknown>
  update(context: { state: unknown }, match: { event: unknown }): Record<string, unknown>
}

describe('the browser half', () => {
  function load() {
    const registered: Array<{ name: string, key?: string, id?: string }> = []
    const definitions: CardDefinition[] = []
    let loaded: { inject: string[], apply(ctx: unknown): void } | undefined
    const window = { __ModuleLoader__: { load: ({ factory }: { factory: (require: (id: string) => unknown) => typeof loaded }) => { loaded = factory(() => ({ createElement: () => null, useEffect() {}, useRef() {}, useState() {}, useSyncExternalStore() {} })) } } }
    new Function('window', readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))(window)
    loaded!.apply({
      // Only the effect that needs no DOM: the stylesheet one writes to `document`.
      effect: (fn: () => unknown, label: string) => label.endsWith('card nodes') ? fn() : undefined,
      uiConversation: { events: { register: (d: CardDefinition) => { definitions.push(d); return () => {} } } },
      slots: { inject: (_name: string, fn: () => void) => fn(), register: (options: { name: string, key?: string, id?: string }) => registered.push({ name: options.name, ...options.key ? { key: options.key } : { id: options.id } }) },
    })
    return { inject: loaded!.inject, registered, definition: definitions[0]! }
  }

  it('draws show_ui calls in their tool row and under a completed turn', () => {
    const { inject, registered } = load()
    expect(inject).toEqual(['slots', 'sessions', 'uiConversation'])
    expect(registered).toEqual([{ name: 'tool.call.toolview', key: 'show_ui' }, { name: 'conversation.chat.turnTail', id: '@daemon/openui' }])
  })

  it('keeps one card node per show_ui call, settled by its own result only', () => {
    const { definition } = load()
    expect(definition.kind).toBe('daemon-openui-card')
    const call = { type: 'tool/call', seq: 5, data: { turn: 2, callId: 'c1', name: 'show_ui', arguments: JSON.stringify({ title: ' Day plan ', program: GOOD }) } }
    const result = (callId: string, isError = false, surfaceOp = 'append') => ({ type: 'tool/result', seq: 6, surfaceOp, data: { turn: 2, message: { source: { kind: 'tool', callId }, isError } } })
    expect(definition.match({ type: 'tool/call', data: { callId: 'c0', name: 'web_fetch', arguments: '{}' } })).toBeNull()
    expect(definition.match(call)).toEqual({ id: 'c1', role: 'start' })
    expect(definition.match(result('c0'))).toBeNull()
    expect(definition.match(result('c1', false, 'replace'))).toBeNull()
    expect(definition.match(result('c1'))).toEqual({ id: 'c1', role: 'update' })
    const state = definition.start({}, { event: call })
    expect(state).toEqual({ callId: 'c1', title: 'Day plan', program: GOOD, ok: null })
    expect(definition.update({ state }, { event: result('c1') })).toMatchObject({ ok: true })
    expect(definition.update({ state }, { event: result('c1', true) })).toMatchObject({ ok: false })
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CLIENT_FILES, buildClient } from '../scripts/build-client.ts'

const built = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

interface Loaded {
  inject: string[]
  apply: (ctx: unknown) => void
}

/** Runs the bundle's factory as dsh would, with stand-ins for React and dsh's primitives. */
function load(): Loaded {
  let factory: ((require: (id: string) => unknown) => Loaded) | undefined
  const window = { __ModuleLoader__: { load: (m: { id: string, factory: typeof factory }) => { expect(m.id).toBe('@daemon/console'); factory = m.factory } } }
  new Function('window', built)(window)
  const component = () => null
  const react = { createElement: () => null, useCallback: (f: unknown) => f, useEffect: () => {}, useMemo: (f: () => unknown) => f(), useState: (v: unknown) => [v, () => {}], useSyncExternalStore: () => null }
  const primitives = new Proxy({}, { get: () => component })
  return factory!((id) => {
    if (id === 'react') return react
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require ${id}`)
  })
}

describe('the console\'s browser half', () => {
  it('is the build of client/*.js (run node packages/console/scripts/build-client.ts after editing them)', () => {
    expect(built).toBe(buildClient())
    for (const name of CLIENT_FILES) expect(built).toContain(`// ---- client/${name}.js`)
  })

  it('loads, and registers Settings > Daemon and every sidebar page with its view', () => {
    const loaded = load()
    expect(loaded.inject).toEqual(['slots', 'sessions'])
    const slots: Array<{ name: string, id?: string, key?: string }> = []
    const styles: string[] = []
    const previews: Array<{ id: string, extensions: string[], loading: string }> = []
    const ctx = {
      sessions: { list: { getSnapshot: () => ({ ids: [], byId: {}, projectionsBySession: {} }), subscribe: () => () => {} } },
      get: () => undefined,
      effect: (f: () => unknown) => { f() },
      slots: { inject: (_: string, f: () => unknown) => f(), register: (s: { name: string, id?: string, key?: string }) => { slots.push(s); return () => {} } },
      inject: (names: string[], f: (scoped: unknown) => void) => {
        if (names[0] === 'documentPreviews') f({ ...ctx, documentPreviews: { register: (d: typeof previews[number]) => { previews.push(d); return () => {} } } })
      },
    }
    const document = { createElement: () => ({ dataset: {}, set textContent(t: string) { styles.push(t) }, remove() {} }), head: { append() {} } }
    Object.assign(globalThis, { document })
    try { loaded.apply(ctx) } finally { Reflect.deleteProperty(globalThis, 'document') }
    expect(slots.filter(s => s.name === 'sidebar.panellist').map(s => s.id))
      .toEqual(['daemon-overview', 'daemon-inbox', 'daemon-runs', 'daemon-activity', 'daemon-learning', 'daemon-automations', 'daemon-computer'])
    expect(slots.filter(s => s.name === 'main').map(s => s.key)).toHaveLength(7)
    expect(slots.some(s => s.name === 'settings.section' && s.id === 'daemon')).toBe(true)
    expect(styles.join('')).toContain('.dmp-stats')
    expect(styles.join('')).toContain('.dmc-form')
    expect(previews).toEqual([expect.objectContaining({ id: '@daemon/console/media', loading: 'bytes-complete' })])
    expect(previews[0]!.extensions).toEqual(expect.arrayContaining(['mp4', 'webm', 'mp3', 'wav']))
    expect(slots.filter(s => s.name === 'sidebar.right.tab.document').map(s => s.key)).toEqual(['@daemon/console/media'])
  })

  // vps: the brain is a server, one computer linked; two: two linked; pc: daemon runs on the owner's PC (Chrome shared there), a laptop linked too.
  it.each(['vps', 'two', 'pc'] as const)('adds My computer to the chat box\'s + menu: offered folders and both browsers go into the message, setup opens the page (%s)', async (mode) => {
    const two = mode === 'two'
    const pc = mode === 'pc'
    const loaded = load()
    const commands: Array<{ name: string, ui: { kind: string, options: () => Promise<Array<{ id: string, label: string, group?: { name: string } }>>, onSelect: (o: { id: string }, s: { sessionId: string }) => void } }> = []
    const drafts: string[] = []
    const panels: string[] = []
    const chat = { get: (name: string) => (name === 'conversation' ? { input: { for: () => ({ setDraft: (t: string) => drafts.push(t) }) } } : undefined) }
    const services: Record<string, unknown> = {
      commandUi: { register: (c: typeof commands[number]) => { commands.push(c); return () => {} } },
      layout: { selectPanel: (id: string) => panels.push(id) },
    }
    const ctx = {
      sessions: { scope: (id: string) => (id === 's1' ? chat : undefined), list: { getSnapshot: () => ({ ids: [], byId: {}, projectionsBySession: {} }), subscribe: () => () => {} } },
      get: () => undefined,
      effect: (f: () => unknown) => { f() },
      slots: { inject: () => {}, register: () => () => {} },
      inject: (names: string[], f: (scoped: unknown) => void) => {
        if (names.includes('commandUi')) f({ ...ctx, get: (name: string) => services[name] })
      },
    }
    const answers: Record<string, unknown> = {
      '/api/daemon/machines': { roots: ['C:\\work\\site'], machines: [
        { name: pc ? 'desk-pc' : 'vps', local: true, linked: true, platform: pc ? 'win32' : 'linux', folders: [] },
        { name: 'laptop', local: false, linked: true, platform: 'win32', folders: [{ name: 'daemon', path: 'C:\\deepseek\\daemon', access: 'write' }] },
        ...two ? [{ name: 'devbox', local: false, linked: true, platform: 'linux', folders: [] }] : [],
      ] },
      '/api/daemon-browser/computer': { own: 'connected on laptop', local: 'not used yet', here: { shared: pc, desktop: pc, platform: pc ? 'win32' : 'linux' } },
    }
    const posted: Array<[string, unknown]> = []
    const fetch = async (url: string, init?: { body?: string }) => {
      if (init?.body !== undefined) posted.push([url, JSON.parse(init.body)])
      return { ok: true, json: async () => answers[url] }
    }
    const document = { createElement: () => ({ dataset: {}, set textContent(_t: string) {}, remove() {} }), head: { append() {} } }
    Object.assign(globalThis, { document })
    const realFetch = globalThis.fetch
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch
    try {
      loaded.apply(ctx)
      const menu = commands.find(c => c.name === 'computer')!
      expect(menu.ui.kind).toBe('popupSelect')
      const options = await menu.ui.options()
      const computers = two ? ['machine:laptop', 'machine:devbox'] : pc ? ['machine:desk-pc', 'machine:laptop'] : []
      // A server's own folders are not "your computer"; the PC's are, by path.
      expect(options.map(o => o.id)).toEqual([...computers, ...pc ? ['here:0'] : [], 'folder:laptop:daemon', 'browser:own', 'browser:local', 'setup'])
      if (two) expect(options[1]).toMatchObject({ label: 'Use devbox in this chat', detail: 'Linux · 0 folders' })
      if (pc) expect(options[0]).toMatchObject({ label: 'Use desk-pc in this chat', detail: 'Windows · daemon runs here' })
      if (pc) menu.ui.onSelect({ id: 'here:0', folder: { machine: 'desk-pc', name: 'site', path: 'C:\\work\\site', here: true } } as never, { sessionId: 's1' })
      menu.ui.onSelect({ id: 'folder:laptop:daemon' }, { sessionId: 's1' })
      menu.ui.onSelect({ id: 'browser:own' }, { sessionId: 's1' })
      menu.ui.onSelect({ id: 'setup' }, { sessionId: 's1' })
      if (two) menu.ui.onSelect({ id: 'machine:devbox' }, { sessionId: 's1' })
      expect(drafts).toEqual([...pc ? ['Work in C:\\work\\site (on desk-pc): '] : [], 'Work in laptop:daemon (on my computer): ', 'In my own Chrome: ', ...two ? ['On devbox: '] : []])
      expect(panels).toEqual(['daemon-computer'])
      // Picking a folder or a computer ties the chat to that computer.
      expect(posted).toEqual([
        ['/api/daemon-browser/chat-machine', { chat: 's1', machine: 'laptop' }],
        ...two ? [['/api/daemon-browser/chat-machine', { chat: 's1', machine: 'devbox' }]] : [],
      ])
    } finally {
      globalThis.fetch = realFetch
      Reflect.deleteProperty(globalThis, 'document')
    }
  })
})

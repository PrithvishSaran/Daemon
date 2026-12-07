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
  const window = { __ModuleLoader__: { load: (m: { id: string, factory: typeof factory }) => { expect(m.id).toBe('@daemon/browser'); factory = m.factory } } }
  new Function('window', built)(window)
  const component = () => null
  const react = { createElement: () => null, Fragment: component, useCallback: (f: unknown) => f, useEffect: () => {}, useMemo: (f: () => unknown) => f(), useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, () => {}] }
  const primitives = new Proxy({}, { get: () => component })
  return factory!((id) => {
    if (id === 'react') return react
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require ${id}`)
  })
}

interface Registered { name: string, id?: string, key?: string }

function mount(withPanel: boolean) {
  const slots: Registered[] = []
  const tabTypes: Array<{ id: string, kind: string, guide?: unknown[] }> = []
  const effects: string[] = []
  const ctx = {
    effect: (f: () => unknown, label: string) => { effects.push(label); if (!label.includes('open the panel')) f() },
    slots: { inject: (_: string, f: () => unknown) => f(), register: (s: Registered) => { slots.push(s); return () => {} } },
    inject: (names: string[], f: (scoped: unknown) => void) => {
      expect(names).toEqual(['sidebarRight', 'sidebarRightTabs'])
      if (withPanel) f({ ...ctx, sidebarRightTabs: { register: (t: typeof tabTypes[number]) => { tabTypes.push(t); return () => {} } }, sidebarRight: {} })
    },
  }
  const document = { createElement: () => ({ dataset: {}, textContent: '', remove() {} }), head: { append() {} } }
  Object.assign(globalThis, { document })
  try { load().apply(ctx) } finally { Reflect.deleteProperty(globalThis, 'document') }
  return { slots, tabTypes, effects }
}

describe('the browser\'s app half', () => {
  it('is the build of client/*.js (run node packages/browser/scripts/build-client.ts after editing them)', () => {
    expect(built).toBe(buildClient())
    for (const name of CLIENT_FILES) expect(built).toContain(`// ---- client/${name}.js`)
  })

  it('registers the Browser page, and the side-panel tab with its guide entry and watcher', () => {
    const { slots, tabTypes, effects } = mount(true)
    expect(slots.filter(s => s.name === 'sidebar.panellist').map(s => s.id)).toEqual(['daemon-browser'])
    expect(slots.filter(s => s.name === 'main').map(s => s.key)).toEqual(['daemon-browser'])
    expect(tabTypes).toEqual([expect.objectContaining({ id: '@daemon/browser/panel', kind: 'daemonBrowser', guide: [expect.objectContaining({ id: 'open' })] })])
    expect(slots.filter(s => s.name === 'sidebar.right.pane.tab').map(s => s.key)).toEqual(['@daemon/browser/panel'])
    expect(effects).toContain('daemon-browser: open the panel when an agent browses')
  })

  it('still gives the Browser page where the app has no side panel', () => {
    const { slots, tabTypes } = mount(false)
    expect(slots.map(s => s.name)).toEqual(['sidebar.panellist', 'main'])
    expect(tabTypes).toEqual([])
  })
})

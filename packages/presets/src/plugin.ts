import type { Context } from '@deepseek-ai/cordis'
import { HIDDEN_PRESETS } from './catalog.ts'

/**
 * Host row `daemon-presets`. Keeps the app's preset picker to daemon's own presets: the roster the
 * browser reads (`agentPresets.list`), and the per-preset rows Settings > Built-in plugins reads
 * (`compositionInventory`, through `pluginInventory.list`), leave out dsh's web presets and daemon's internal lanes, which
 * stay registered, so old sessions on them still open and daemon's plugins still start them. dsh has
 * no "hidden" flag on a preset, so this wraps the registry's remote list on this host; if dsh ever
 * dispatches it differently, the only effect is that those rows show again. Also the row dsh attaches
 * the `suggest_preset` card (`lib/client.js`) to by package name.
 */

export const name = 'daemon-presets'
export const inject = ['agentPresets']

interface Roster {
  readonly presets: ReadonlyArray<{ readonly id: string }>
}

interface Registry {
  remoteExportList(): Promise<Roster>
  compositionInventory(): Promise<ReadonlyArray<{ readonly id: string }>>
}

export function pickable<R extends Roster>(roster: R): R {
  return { ...roster, presets: roster.presets.filter(p => !HIDDEN_PRESETS.has(p.id)) }
}

export function apply(ctx: Context): void {
  const registry = (ctx as unknown as { agentPresets: Registry }).agentPresets
  const list = registry.remoteExportList
  const inventory = registry.compositionInventory
  ctx.effect(() => {
    Object.defineProperty(registry, 'remoteExportList', {
      configurable: true,
      writable: true,
      value: async function remoteExportList(this: Registry) {
        return pickable(await list.call(this))
      },
    })
    Object.defineProperty(registry, 'compositionInventory', {
      configurable: true,
      writable: true,
      value: async function compositionInventory(this: Registry) {
        return (await inventory.call(this)).filter(p => !HIDDEN_PRESETS.has(p.id))
      },
    })
    return () => {
      delete (registry as unknown as Record<string, unknown>).remoteExportList
      delete (registry as unknown as Record<string, unknown>).compositionInventory
    }
  })
}

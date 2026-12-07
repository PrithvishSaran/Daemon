import type { Context } from '@deepseek-ai/cordis'
import { capabilitiesText } from './capabilities.ts'
import { presetInfo } from './catalog.ts'
import { type SuggestPresetTool, suggestPresetTool } from './guide.ts'

/**
 * Mounted in each of daemon's pickable presets with `config.preset` naming that preset: the capability
 * map (`capabilities.ts`) in its system prompt on every turn, and the `suggest_preset` tool, whose card
 * (`lib/client.js`) opens a new chat on the suggested preset with the task.
 */

export const name = 'daemon-preset-guide'
export const inject = ['tools', 'systemPrompt']

export interface Config {
  readonly preset: string
}

interface Seams {
  tools: { register(tool: SuggestPresetTool): () => void }
  systemPrompt: {
    section(section: { name: string, order: number, interpolate: false, text: string }): () => void
    getSectionOrder(name: 'DEPLOYMENT_PERSONA_SUFFIX'): number
  }
}

export function apply(ctx: Context, config: Config): void {
  const current = presetInfo(config?.preset ?? '')
  if (current === undefined) throw new Error(`daemon-preset-guide: unknown preset "${String(config?.preset)}"`)
  const seams = ctx as unknown as Seams
  seams.tools.register(suggestPresetTool(current))
  seams.systemPrompt.section({
    name: 'daemon-capabilities',
    order: seams.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 10,
    interpolate: false,
    text: capabilitiesText(current),
  })
}

import { PRESETS, type PresetInfo, presetInfo } from './catalog.ts'

/**
 * `suggest_preset`: dsh fixes a session's preset at its first turn, so a switch is a new chat on the
 * other preset, started by the owner's button with the task. The prompt side is in `capabilities.ts`.
 */

export interface SuggestPresetTool {
  readonly name: 'suggest_preset'
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>) => Promise<Suggestion>
}

export interface Suggestion {
  readonly preset: string
  readonly name: string
  readonly reason: string
  readonly task: string
}

export function suggestPresetTool(current: PresetInfo): SuggestPresetTool {
  const others = PRESETS.filter(p => p.id !== current.id)
  return {
    name: 'suggest_preset',
    description: 'Offer the owner a new chat on another preset when this one cannot do the task or another is made for it. '
      + 'The owner sees the reason and a button that opens that chat with the task filled in.',
    parameters: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: others.map(p => p.id), description: 'The preset that fits the task.' },
        reason: { type: 'string', description: 'One sentence: what this preset lacks or why that one fits.' },
        task: { type: 'string', description: 'The task restated in full, as the first message of the new chat.' },
      },
      required: ['preset', 'reason', 'task'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const { name } = value as Suggestion
        return [{ type: 'text', text: `The owner sees a button that opens a new ${name} chat with the task. Tell them in one sentence and stop.` }]
      },
    },
    execute: async (args) => {
      const target = presetInfo(String(args.preset ?? ''))
      if (target === undefined || target.id === current.id) throw new Error(`preset must be one of ${others.map(p => p.id).join(', ')}`)
      const reason = String(args.reason ?? '').trim()
      const task = String(args.task ?? '').trim()
      if (reason === '' || task === '') throw new Error('reason and task are both needed')
      return { preset: target.id, name: target.name, reason, task }
    },
  }
}

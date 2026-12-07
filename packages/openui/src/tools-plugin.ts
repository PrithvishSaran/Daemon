import type { Context } from '@deepseek-ai/cordis'
import { OPENUI_GUIDE, checkProgram } from './check.ts'
import { CARDS_GUIDE, TEACHING_GUIDE } from './teaching.ts'

/**
 * Mounted in every pickable preset: the `show_ui` tool. With `config.teaching` (the `daemon-chat`
 * preset) the system prompt also carries how to teach with cards and the whole openui-lang guide. In
 * every other preset the prompt carries only when a card helps (`CARDS_GUIDE`), and the guide (about
 * 9k tokens) comes from the `ui_guide` tool when the session draws its first card. The card itself is
 * drawn in the browser by `lib/client.js` from the call's arguments as they stream; this host half
 * checks the finished program and refuses a broken one.
 */

export const name = 'daemon-openui-tools'
export const inject = ['tools', 'systemPrompt']

export interface Config {
  /** Chat: the teaching section and the whole guide in the prompt, no `ui_guide`. */
  readonly teaching?: boolean
}

interface Tool<Name extends string, Result> {
  readonly name: Name
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>) => Promise<Result>
}

export type ShowUiTool = Tool<'show_ui', { shown: true, title: string, statements: number }>
export type UiGuideTool = Tool<'ui_guide', { chars: number }>

interface Seams {
  tools: { register(tool: ShowUiTool | UiGuideTool): () => void }
  systemPrompt: {
    section(section: { name: string, order: number, interpolate: false, text: string }): () => void
    getSectionOrder(name: 'TOOLS_SDK'): number
  }
}

export function showUiTool(guideFrom: 'prompt' | 'tool' = 'prompt'): ShowUiTool {
  return {
    name: 'show_ui',
    description: `Show the user an interactive card in the chat, written in openui-lang (${guideFrom === 'prompt' ? 'see "openui-lang" in your instructions' : 'call ui_guide first if its guide is not in your context'}). `
      + 'The card draws while you write it. A program with errors is refused with the exact problems: fix them and call again with the whole program.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A few words naming the card, for the transcript.' },
        program: { type: 'string', description: 'The whole openui-lang program, one statement per line, starting with root.' },
      },
      required: ['title', 'program'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const { title, statements } = value as { title: string, statements: number }
        return [{ type: 'text', text: `The card "${title}" is on the user's screen (${statements} statements). Do not repeat what it shows; at most add a sentence about it.` }]
      },
    },
    execute: async (args) => {
      const program = typeof args.program === 'string' ? args.program : ''
      if (program.trim() === '') throw new Error('program is empty: write the whole openui-lang program')
      const { statements, problems } = checkProgram(program)
      if (problems.length > 0) {
        throw new Error(`The card was not drawn. Fix these and call show_ui again with the whole program:\n${problems.map(p => `- ${p}`).join('\n')}`)
      }
      return { shown: true, title: typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : 'Card', statements }
    },
  }
}

export function uiGuideTool(): UiGuideTool {
  return {
    name: 'ui_guide',
    description: 'The openui-lang guide for show_ui: syntax, every component and function, rules and worked examples. Call it once before your first card, and again only if it is no longer in your context.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: () => [{ type: 'text', text: `# openui-lang\n\n${OPENUI_GUIDE}` }],
    },
    execute: async () => ({ chars: OPENUI_GUIDE.length }),
  }
}

export function apply(ctx: Context, config?: Config): void {
  const seams = ctx as unknown as Seams
  const order = seams.systemPrompt.getSectionOrder('TOOLS_SDK')
  if (config?.teaching === true) {
    seams.tools.register(showUiTool('prompt'))
    seams.systemPrompt.section({ name: 'daemon-chat-teaching', order: order + 9, interpolate: false, text: TEACHING_GUIDE })
    seams.systemPrompt.section({ name: 'daemon-openui', order: order + 10, interpolate: false, text: `# openui-lang\n\n${OPENUI_GUIDE}` })
    return
  }
  seams.tools.register(showUiTool('tool'))
  seams.tools.register(uiGuideTool())
  seams.systemPrompt.section({ name: 'daemon-cards', order: order + 10, interpolate: false, text: CARDS_GUIDE })
}

import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'

/** A Desk tool bound to the message the session is answering; the kernel scopes it to that Person. */
export function tool(name: string, description: string, properties: Record<string, unknown>, required: string[], run: (args: Record<string, unknown>, message: CurrentMessage) => Promise<unknown>, current: () => CurrentMessage | undefined): RawTool {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) {
      const message = current()
      if (!message) throw new Error('there is no conversation open')
      return run(args, message)
    },
  }
}

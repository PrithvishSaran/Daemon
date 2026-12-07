import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { type ResourceHost, applyMachineContext } from './agent.ts'

/** Mounted in an agent preset; workers get it through `@daemon/hands-baton`. */

export const name = 'daemon-machine-resources'
export const inject = ['tools', 'agents']

const NOTE_KIND = 'machine-resources'

export function apply(ctx: unknown): void {
  applyMachineContext(ctx as ResourceHost, text => createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: NOTE_KIND, form: 'snapshot', sections: [{ name: NOTE_KIND, text }] },
  } as never))
}

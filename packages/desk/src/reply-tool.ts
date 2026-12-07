import type { KernelClient } from '@daemon/core'
import type { RawTool } from './dsh-seams.ts'

/** What the reply tool needs to know about the message the Desk is currently answering. */
export interface CurrentMessage {
  readonly threadId: string
  readonly triggerId: string
  readonly envelopeId: string
}

const PURPOSES = ['ack', 'answer', 'question', 'result'] as const

/**
 * `reply`: the Desk's only way to send. The kernel checks purpose, word cap and
 * idempotency; a refusal returns to the model as a tool error so it can shorten and resend. An ack
 * uses the request's ack key, so a request gets at most one, including the restart ack.
 */
export function replyTool(kernel: KernelClient, current: () => CurrentMessage | undefined, answered: (triggerId: string) => boolean = () => false): RawTool {
  return {
    name: 'reply',
    description: 'Send a message to the person you are talking with. This is the only way anything you write reaches them.',
    parameters: {
      type: 'object',
      properties: {
        purpose: { type: 'string', enum: [...PURPOSES], description: 'answer | ack | question | result' },
        text: { type: 'string', description: 'The message. Plain and brief.' },
      },
      required: ['purpose', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const message = current()
      if (!message) throw new Error('there is no conversation to reply to')
      // An edit proposal (at most two messages per chat edit) or a Ticket ack is the request's whole reply.
      if (answered(message.triggerId)) throw new Error('this request was already answered by your edit proposal or Ticket acknowledgement; send nothing else for it')
      const purpose = String(args.purpose) as typeof PURPOSES[number]
      if (!PURPOSES.includes(purpose)) throw new Error(`unknown purpose ${String(args.purpose)}`)
      const idempotencyKey = purpose === 'ack' ? `ack:${message.triggerId}` : `${purpose}:${message.triggerId}:${exec.callId}`
      try {
        await kernel.call('gateway.enqueue', {
          threadId: message.threadId,
          purpose,
          text: String(args.text),
          replyToEnvelopeId: message.envelopeId,
          idempotencyKey,
        })
        return { sent: true }
      } catch (error) {
        if ((error as { code?: string }).code === 'duplicate') return { sent: false, reason: 'this request was already acknowledged' }
        throw error
      }
    },
  }
}

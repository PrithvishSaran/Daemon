import type { DecisionItem } from '@daemon/contract'
import type { KernelClient } from '@daemon/core'
import type { RawTool } from '@daemon/desk/dsh-seams'

/**
 * The Router's only tools: `decide`, a read-only `ticket_lookup`, and `stop_ticket` for
 * Tickets a rule opened. No shell, files, memory or messaging; the kernel validates every call.
 */

const QUOTE = { type: 'string', description: 'Copied exactly from the message.' }

function rawTool(name: string, description: string, properties: Record<string, unknown>, required: string[], run: (args: Record<string, unknown>) => Promise<unknown>): RawTool {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: args => run(args),
  }
}

export function routerTools(kernel: Pick<KernelClient, 'call'>): RawTool[] {
  return [
    rawTool('decide', 'Record decisions for one or more candidates. Each item is checked on its own; a refused item says why and leaves the others.', {
      decisions: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          properties: {
            triggerId: { type: 'string', description: 'The candidate id from its card.' },
            outcome: { type: 'string', enum: ['accept', 'ignore'] },
            ruleJudgements: {
              type: 'array',
              items: {
                type: 'object',
                properties: { ruleId: { type: 'string' }, matched: { type: 'boolean' }, reason: { type: 'string' } },
                required: ['ruleId', 'matched', 'reason'],
                additionalProperties: false,
              },
            },
            title: { type: 'string', description: 'Accept only: the work in at most 80 characters.' },
            evidence: {
              type: 'object',
              description: 'Accept only.',
              properties: { scope: QUOTE, wanted: QUOTE, settled: QUOTE },
              required: ['scope', 'wanted', 'settled'],
              additionalProperties: false,
            },
            reason: { type: 'string' },
          },
          required: ['triggerId', 'outcome', 'ruleJudgements', 'reason'],
          additionalProperties: false,
        },
      },
    }, ['decisions'], async (args) => {
      const { results } = await kernel.call('router.decide', { decisions: args.decisions as DecisionItem[] })
      return { results }
    }),

    rawTool('ticket_lookup', 'Tickets already open (or recently finished) on a thread, newest first.', {
      threadId: { type: 'string', description: 'The thread id from a card.' },
    }, ['threadId'], async args => kernel.call('router.lookup', { threadId: String(args.threadId) }).then(({ tickets }) => ({
      tickets: tickets.map(t => ({ ticketId: t.ticketId, title: t.title, stage: t.stage, requester: t.requester, createdAt: t.createdAt })),
    }))),

    rawTool('stop_ticket', 'Stop a Ticket a rule opened, when its thread shows nobody wants it any more. It can never run again.', {
      ticketId: { type: 'string' },
      reason: { type: 'string', description: 'Why, in a few words.' },
    }, ['ticketId', 'reason'], async args => kernel.call('router.stop', { ticketId: String(args.ticketId), reason: String(args.reason) })),
  ]
}

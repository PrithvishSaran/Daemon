import type { KernelClient } from '@daemon/core'
import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'
import { tool } from './tool.ts'

/**
 * The Desk's Ticket tools: hand work that needs running code to the background
 * as a Ticket, look at it, add a note for it, stop it. `ticket_create` sends the request's ack
 * (with the done criteria), which is the whole reply to that request.
 */

const TICKET_ID = { type: 'string', description: 'The Ticket id from ticket_status' }

export function ticketTools(kernel: KernelClient, current: () => CurrentMessage | undefined, answered: (triggerId: string) => void): RawTool[] {
  return [
    tool('ticket_create', [
      'Hand a request that needs real work (running commands, editing files, research that takes a while) to a background worker.',
      'Give a short title, the scope (what to do and what not to do), and 1-5 done criteria.',
      'Put the person\'s exact words in a criterion\'s quote when they said it; leave quote out otherwise (it shows as assumed).',
      'This sends the acknowledgement for you, so send nothing else for this request. Use class quick for one short step, task for work that takes several steps, campaign for a large job of many tasks over hours or days (a planner writes a contract and a checker judges it).',
    ].join(' '), {
      class: { type: 'string', enum: ['quick', 'task', 'campaign'] },
      title: { type: 'string', description: 'At most 80 characters.' },
      scope: { type: 'string', description: 'What the worker may do, and what it must not.' },
      criteria: {
        type: 'array',
        items: {
          type: 'object',
          properties: { text: { type: 'string' }, quote: { type: 'string', description: 'The person\'s exact words, if they said it.' } },
          required: ['text'],
          additionalProperties: false,
        },
      },
      minutes: { type: 'integer', description: 'Wall-time budget, if the person gave one.' },
      folder: {
        type: 'string',
        description: 'Only when the owner named a folder to work on: its absolute path on this machine, or <machine>:<folder> for a folder another machine offers ("on my laptop": read daemon_status section "sites" for the name, e.g. laptop:daemon). Leave out otherwise (the work gets its own new folder).',
      },
      folderMode: {
        type: 'string',
        enum: ['direct', 'copy'],
        description: 'With folder, only if the owner said so in this request: direct = work in the folder itself, copy = work on a copy. Otherwise leave out and they are asked.',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only when the owner sent files the work needs: their saved paths exactly as the message lists them (at most 10). The worker finds them in its folder.',
      },
    }, ['class', 'title', 'scope', 'criteria'], async (args, message) => {
      const { ticketId } = await kernel.call('tickets.create', {
        triggerId: message.triggerId,
        class: args.class as 'quick' | 'task' | 'campaign',
        title: String(args.title),
        scope: String(args.scope),
        criteria: args.criteria as Array<{ text: string, quote?: string }>,
        ...typeof args.minutes === 'number' ? { minutes: args.minutes } : {},
        ...typeof args.folder === 'string' ? { folder: args.folder } : {},
        ...args.folderMode === 'direct' || args.folderMode === 'copy' ? { folderMode: args.folderMode } : {},
        ...Array.isArray(args.files) && args.files.length > 0 ? { files: args.files.map(String) } : {},
      })
      answered(message.triggerId)
      return { ticketId, acknowledged: true }
    }, current),

    tool('ticket_status', 'Look at the person\'s live Tickets, or one Ticket by id: stage, why it is parked, the last report.', {
      ticketId: TICKET_ID,
    }, [], async (args, message) => {
      const { tickets } = await kernel.call('tickets.status', { triggerId: message.triggerId, ...typeof args.ticketId === 'string' ? { ticketId: args.ticketId } : {} })
      return {
        tickets: tickets.map(t => ({ ticketId: t.ticketId, title: t.title, class: t.class, stage: t.stage, reason: t.reason, lastReport: t.lastReport, workspace: t.workspace, createdAt: t.createdAt })),
      }
    }, current),

    tool('ticket_message', 'Pass what the person just said about a Ticket to its worker: it reaches the next step, and resumes a parked Ticket. Then answer them briefly.', {
      ticketId: TICKET_ID,
      text: { type: 'string', description: 'Their words, or a faithful short summary of them.' },
    }, ['ticketId', 'text'], async (args, message) => {
      return kernel.call('tickets.message', { triggerId: message.triggerId, ticketId: String(args.ticketId), text: String(args.text) })
    }, current),

    tool('ticket_stop', 'Stop a Ticket the person no longer wants. It can never run again.', {
      ticketId: TICKET_ID,
      reason: { type: 'string', description: 'Why, in a few words.' },
    }, ['ticketId', 'reason'], async (args, message) => {
      return kernel.call('tickets.stop', { triggerId: message.triggerId, ticketId: String(args.ticketId), reason: String(args.reason) })
    }, current),
  ]
}

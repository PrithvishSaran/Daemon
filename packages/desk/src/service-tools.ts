import { ROUTINE_EXAMPLE, ROUTINE_FORMAT, WATCH_EXAMPLE, WATCH_FORMAT } from '@daemon/contract'
import type { KernelClient } from '@daemon/core'
import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'
import { tool } from './tool.ts'

/**
 * The service desk on the owner's Desk: ask for a routine, a watch or a site in chat.
 * The Desk writes the whole file; the kernel compiles it, writes the card's summary itself from the
 * compiled file, and nothing exists until the owner presses Apply. Each card is the whole reply.
 */

export function serviceTools(kernel: KernelClient, current: () => CurrentMessage | undefined, answered: (triggerId: string) => void): RawTool[] {
  const propose = (kind: 'routine' | 'watch') => async (args: Record<string, unknown>, message: CurrentMessage) => {
    const { proposalId } = await kernel.call('files.propose', { triggerId: message.triggerId, kind, text: String(args.file) })
    answered(message.triggerId)
    return { proposed: true, proposalId, note: 'The owner has the file with Apply / Discard. Do not send another message for this request.' }
  }
  return [
    tool('routine_propose', [
      'When the owner asks for something to be done on a schedule ("every morning…", "each Friday…"), write the routine file and propose it.',
      ROUTINE_FORMAT,
      `Example:\n${ROUTINE_EXAMPLE}`,
    ].join(' '), { file: { type: 'string', description: 'The whole routine file: YAML front matter between --- lines, then instructions.' } }, ['file'], propose('routine'), current),
    tool('watch_propose', [
      'When the owner asks to be told when something breaks or changes ("tell me when the tests go red", "watch my site"), write a watch file and propose it. A watch is checked by code and costs no quota while healthy.',
      WATCH_FORMAT,
      `Example:\n${WATCH_EXAMPLE}`,
    ].join(' '), { file: { type: 'string', description: 'The whole watch file: YAML front matter between --- lines, then notes for the owner.' } }, ['file'], propose('watch'), current),
    tool('site_adopt', 'When the owner asks you to set yourself up for a folder ("set yourself up for C:\\\\code\\\\app"), adopt it as a site. The owner gets the measured site and one question; that is your whole reply.', {
      folder: { type: 'string', description: 'The absolute folder path the owner named.' },
      name: { type: 'string', description: 'Optional short site name: lower-case letters, digits, dashes.' },
    }, ['folder'], async (args, message) => {
      const { site } = await kernel.call('sites.adopt', { triggerId: message.triggerId, folder: String(args.folder), ...typeof args.name === 'string' && args.name !== '' ? { name: args.name } : {} })
      answered(message.triggerId)
      return { adopted: site, note: 'The owner has the site with a question. Do not send another message for this request.' }
    }, current),
  ]
}

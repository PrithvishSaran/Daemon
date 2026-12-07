import type { DatabaseSync } from 'node:sqlite'
import type { KernelClient } from '@daemon/core'
import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'
import { tool } from './tool.ts'

/**
 * House rules on the owner's Desk: the live rules whose surface is `chat`, read from
 * `os.db` read-only into the Desk's context slot, and `rule_propose`, which puts a rule the owner
 * asked for on a lesson card. The Desk never stores a rule itself: the owner's Keep does.
 */

export function chatRules(db: DatabaseSync): Array<{ ruleId: string, text: string }> {
  return db.prepare("SELECT rule_id, text FROM house_rules WHERE surface = 'chat' AND status IN ('trial', 'active') ORDER BY updated_at DESC LIMIT 20").all()
    .map(r => ({ ruleId: String(r.rule_id), text: String(r.text) }))
}

export function chatRulesBlock(rules: ReadonlyArray<{ text: string }>): string {
  if (rules.length === 0) return ''
  return ['<house-rules trust="owner-approved">', 'How the owner asked you to talk with them:', ...rules.map((r, i) => `${i + 1}. ${r.text}`), '</house-rules>'].join('\n')
}

export function ruleProposeTool(kernel: KernelClient, current: () => CurrentMessage | undefined, answered: (triggerId: string) => void): RawTool {
  return tool('rule_propose', [
    'When the owner tells you how things should be done from now on ("from now on always…", "stop doing…"), propose it as one house rule.',
    'Write the rule as one plain sentence of at most 400 characters. surface "work" is for background work, "chat" for how you talk with the owner.',
    'The owner gets the exact text with Keep / Discard; nothing is stored until they press Keep. That message is your whole reply to this request.',
  ].join(' '), {
    text: { type: 'string', description: 'The rule, one sentence.' },
    surface: { type: 'string', enum: ['work', 'chat'] },
    sites: { type: 'array', items: { type: 'string' }, description: 'Optional: site names the rule is limited to.' },
  }, ['text', 'surface'], async (args, message) => {
    const sites = Array.isArray(args.sites) && args.sites.length > 0 ? args.sites.map(String) : undefined
    const { cardId, offered } = await kernel.call('rules.propose', {
      triggerId: message.triggerId, text: String(args.text), surface: args.surface === 'chat' ? 'chat' : 'work', ...sites ? { sites } : {},
    })
    answered(message.triggerId)
    return { proposed: true, cardId, note: offered ? 'The owner has the rule with Keep / Discard. Do not send another message for this request.' : 'Today\'s lesson cards are used up; it waits under /lessons. Tell the owner that in one line.' }
  }, current)
}

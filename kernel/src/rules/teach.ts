import { TOOL_NAME } from '@daemon/contract'
import type { Sites } from '../sites/sites.ts'
import type { LessonCards } from './cards.ts'
import type { HouseRules } from './rules.ts'

/**
 * `/teach [in <site>: | for chat:] <rule>`: the owner's own words stored verbatim as
 * a rule on trial, with no model call. A sentence that is really a fact about the machine is not
 * stored: the tools it names are measured instead (the redirect from G1).
 */

export function teach(args: string, deps: { rules: HouseRules, cards: LessonCards, sites: Sites, maxTrial: number }): string {
  const parsed = /^(?:in\s+([a-z0-9][a-z0-9-]{0,39})\s*:|for\s+chat\s*:)?\s*([\s\S]*)$/i.exec(args.trim())!
  const site = parsed[1]?.toLowerCase() ?? null
  const surface = /^for\s+chat\s*:/i.test(args.trim()) ? 'chat' as const : 'work' as const
  const text = parsed[2]!.trim()
  if (text === '') return 'Use /teach <rule>, /teach in <site>: <rule>, or /teach for chat: <rule>.'
  if (site !== null && deps.sites.byName(site) === null) return `No site ${site}. A folder becomes a site the first time work is done in it.`
  const refused = deps.cards.check(text)
  if (refused?.startsWith('never-capture')) return redirect(text, deps.sites)
  if (refused !== null) return `Not stored: ${refused}.`
  if (deps.rules.trialCount() >= deps.maxTrial) return `${deps.maxTrial} rules are already on trial; retire one first (/lessons).`
  const rule = deps.rules.create({ text, surface, scope: site === null ? {} : { sites: [site] }, source: 'teach', cardId: null })
  return `Kept on trial as ${rule.name}. In use from the next ${surface === 'chat' ? 'conversation' : 'task'}. /skill rollback ${rule.name} removes it.`
}

/** "pwsh is not installed" → measure `pwsh` and say what is known; the sentence goes nowhere. */
function redirect(text: string, sites: Sites): string {
  const names = toolNames(text)
  if (names.length === 0) return 'That reads as a fact about this machine, which I measure rather than store as a rule. Name the tool (for example `pwsh`) and I will check it.'
  sites.requestTools(names, false)
  const machine = sites.machine().siteId
  const known = names.map((name) => {
    const fact = sites.facts.get(machine, 'tool', name)
    if (fact === null) return `\`${name}\`: checking now`
    const day = fact.observedAt.slice(0, 10)
    return fact.value.present === true ? `\`${name}\` is installed (checked ${day})` : `\`${name}\` is not on PATH (checked ${day})`
  })
  return `That is a fact about this machine, so I measure it instead of storing your sentence: ${known.join('; ')}. Workers are told what the probe finds.`
}

function toolNames(text: string): string[] {
  const found = new Set<string>()
  for (const m of text.matchAll(/`([^`]{1,40})`/g)) found.add(m[1]!.toLowerCase())
  for (const m of text.matchAll(/\b([A-Za-z0-9._+-]{1,32})(?::\s*command not found|\s+(?:is\s+)?not\s+(?:installed|on\s+(?:the\s+)?PATH|found))/gi)) found.add(m[1]!.toLowerCase())
  return [...found].filter(n => TOOL_NAME.test(n) && !['it', 'that', 'this', 'which'].includes(n)).slice(0, 5)
}

import type { DatabaseSync } from 'node:sqlite'
import type { OutboxDraft, QuestionAsk } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import type { Edits } from '../edits/edits.ts'
import type { PolicyChanges } from '../policy/changes.ts'
import type { Platforms } from './platforms.ts'
import type { MemoryLevel1 } from '../memory/level1.ts'
import type { ForgetPlan, Memory } from '../memory/memory.ts'
import type { Identity } from './identity.ts'
import type { Questions } from './questions.ts'
import { parseQuietWindow } from './quiet.ts'

/**
 * Chat commands the kernel runs itself: the ones that change kernel state, so they work
 * while the host is down or paused. `/new`, `/status` and `/stop` are the host's. A command message
 * the kernel handles never reaches a Desk, and neither does a button press or a free-text answer to
 * an open question.
 */

export interface CommandDeps {
  readonly db: DatabaseSync
  readonly ledger: Ledger
  readonly identity: Identity
  readonly questions: Questions
  readonly memory: Memory
  readonly memoryLevel1: Pick<MemoryLevel1, 'setEnabled' | 'status'>
  readonly edits: Edits
  readonly policyChanges: PolicyChanges
  readonly platforms: Pick<Platforms, 'press'>
  readonly now: () => Date
  readonly send: (draft: OutboxDraft) => void
  readonly ask: (question: QuestionAsk & { answererPersonId: string }) => string
  readonly pause: (actor: string) => void
  readonly resume: (actor: string) => void
  readonly resumeBlocked?: () => string | null
  readonly adapters: () => ReadonlyArray<{ platform: string, state: string }>
  readonly resumeAdapter: (platform: string) => boolean
  /** `/mode`: the rules with their modes and a week's tally, and changing one rule's mode. */
  readonly rules: { readonly summary: () => string, readonly setMode: (ruleId: string, mode: 'off' | 'observe' | 'auto', actor: string) => string }
  /** `/skills`, `/skill pin|unpin|lock|unlock|rollback NAME`. */
  readonly skills: { readonly list: () => string, readonly flag: (name: string, action: 'pin' | 'unpin' | 'lock' | 'unlock' | 'rollback') => string }
  /** `/wrong [what]`: queue this conversation as a correction for the learner; returns the reply. */
  readonly correction: (threadId: string, note: string) => string
  /** The service desk: button presses, sites, watches and routines from chat. */
  readonly service?: {
    /** A press about a file proposal, adoption, the starter pack or self-work; null when it is none of those. '' means the reply was already sent. */
    readonly press: (buttonArgs: string, senderClass: string, actor: string, threadId: string) => string | 'ignored' | null
    readonly adopt: (args: string, threadId: string, key: string) => string | null
    readonly sites: () => string
    readonly siteRemove: (name: string) => string
    readonly watches: () => string
    readonly watchSwitch: (id: string, on: boolean) => string
    readonly routines: () => string
    readonly routineSwitch: (id: string, on: boolean) => string
    /** One brain, many machines: `/site pair|revoke` (null when the arguments are neither), the machine lines of `/sites`, `/brain`. */
    readonly machines?: {
      readonly command: (args: string, threadId: string) => string | null
      readonly list: () => string
      /** Null when the reply was already sent (`/brain handover` says its own last words). */
      readonly brain: (args: string, threadId: string) => string | null
    }
  }
  /** The short loop's Ask lane: lesson cards, `/teach`, `/lessons`, house-rule restore and rollback. */
  readonly lessons?: {
    readonly press: (buttonArgs: string, senderClass: string, actor: string) => { cardId: string, text: string } | 'ignored' | null
    readonly teach: (args: string) => string
    readonly list: () => string
    readonly decide: (index: number, action: 'keep' | 'discard') => string
    /** A house rule's `/skill restore|rollback`; null when NAME is not a house rule. */
    readonly rule: (name: string, action: 'restore' | 'rollback') => string | null
    /** The owner's 👍 or 👎 on one of daemon's messages; settled here, never shown to a model. */
    readonly reaction: (threadId: string, platformMessageId: string, value: 'up' | 'down') => void
    /** `/score`: this week's scorecard. */
    readonly score: () => string
    /** `/standing`, `/standing remove N`. */
    readonly standing: (args: string) => string
  }
}

/** `owner`: only the owner; `self`: owner or trusted, about themselves. In groups only the owner runs any. */
const KERNEL_COMMANDS: Record<string, 'owner' | 'self'> = {
  pair: 'owner',
  pause: 'owner',
  resume: 'owner',
  platform: 'owner',
  mode: 'owner',
  wrong: 'owner',
  skills: 'owner',
  skill: 'owner',
  teach: 'owner',
  lessons: 'owner',
  standing: 'owner',
  score: 'owner',
  adopt: 'owner',
  sites: 'owner',
  site: 'owner',
  brain: 'owner',
  watches: 'owner',
  watch: 'owner',
  routines: 'owner',
  routine: 'owner',
  quiet: 'self',
  sethome: 'self',
  remember: 'self',
  forget: 'self',
  memory: 'self',
}

/** Memory captures the owner only. */
const MEMORY_COMMANDS = new Set(['remember', 'forget', 'memory'])
const FORGET_TIMEOUT_SECONDS = 600

export function isKernelCommand(name: string): boolean {
  return Object.hasOwn(KERNEL_COMMANDS, name)
}

interface Message {
  readonly triggerId: string
  readonly envelopeId: string
  readonly threadId: string
  readonly threadKind: string
  readonly accountId: string
  readonly personId: string | null
  readonly senderClass: string
  readonly text: string
  readonly command: { name: string, args: string } | null
}

export class KernelCommands {
  private readonly deps: CommandDeps

  constructor(deps: CommandDeps) {
    this.deps = deps
  }

  /** Handles an explicit Trigger if it is the kernel's to handle. Returns whether it did. */
  intercept(triggerId: string): boolean {
    const m = this.message(triggerId)
    if (m.command?.name === 'reaction') {
      const parsed = /^(.{1,200}):(up|down)$/.exec(m.command.args)
      if (parsed && m.senderClass === 'owner') this.deps.lessons?.reaction(m.threadId, parsed[1]!, parsed[2] as 'up' | 'down')
      else this.deps.ledger.append({ kind: 'feedback.refused', actor: m.accountId, subject: m.triggerId, data: { reason: m.senderClass === 'owner' ? 'malformed' : 'not the owner' } })
      return true
    }
    if (m.command?.name === 'button') {
      const edit = this.deps.edits.press(m.command.args, m.senderClass, m.accountId)
      if (edit !== null) {
        if (edit !== 'ignored') {
          this.deps.send({ threadId: m.threadId, purpose: 'answer', text: edit.text, replyToEnvelopeId: m.envelopeId, idempotencyKey: `edit-done:${edit.editId}` })
        }
        return true
      }
      const change = this.deps.policyChanges.press(m.command.args, m.senderClass, m.accountId)
      if (change !== null) {
        if (change !== 'ignored') {
          this.deps.send({ threadId: m.threadId, purpose: 'answer', text: change.text, replyToEnvelopeId: m.envelopeId, idempotencyKey: `policy-done:${change.changeId}` })
        }
        return true
      }
      const platform = this.deps.platforms.press(m.command.args, m.senderClass, m.accountId)
      if (platform !== null) {
        if (platform !== 'ignored') {
          void platform.done.then(text => this.deps.send({ threadId: m.threadId, purpose: 'answer', text, replyToEnvelopeId: m.envelopeId, idempotencyKey: `platform-done:${platform.changeId}` }))
        }
        return true
      }
      const service = this.deps.service?.press(m.command.args, m.senderClass, m.accountId, m.threadId) ?? null
      if (service !== null) {
        if (service !== 'ignored' && service !== '') {
          this.deps.send({ threadId: m.threadId, purpose: 'answer', text: service, replyToEnvelopeId: m.envelopeId, idempotencyKey: `press-done:${m.triggerId}` })
        }
        return true
      }
      const card = this.deps.lessons?.press(m.command.args, m.senderClass, m.accountId) ?? null
      if (card !== null) {
        if (card !== 'ignored') {
          this.deps.send({ threadId: m.threadId, purpose: 'answer', text: card.text, replyToEnvelopeId: m.envelopeId, idempotencyKey: `lesson-done:${card.cardId}` })
        }
        return true
      }
      const pressed = this.deps.questions.pressButton(m.command.args, m.personId, m.accountId)
      if (pressed === 'answered') this.afterAnswer(m.command.args)
      return pressed !== 'not-a-question'
    }
    if (m.command === null) return this.deps.questions.answerWithText(m.threadId, m.personId, m.accountId, m.text)
    const who = KERNEL_COMMANDS[m.command.name]
    if (who === undefined) return false
    const allowed = m.senderClass === 'owner' || (who === 'self' && m.threadKind === 'dm')
    const reply = !allowed
      ? { text: `Only my owner can use /${m.command.name}${m.threadKind === 'dm' ? '' : ' in a group'}.` }
      : MEMORY_COMMANDS.has(m.command.name) && m.senderClass !== 'owner'
        ? { text: 'For now I keep memory only about my owner, so there is nothing about you to show or change.' }
        : this.run(m, m.command.name, m.command.args.trim())
    if (reply === null) return true
    this.deps.send({
      threadId: m.threadId, purpose: 'answer', text: reply.text, replyToEnvelopeId: m.envelopeId,
      idempotencyKey: `answer:${triggerId}`, ...(reply.interrupt ? { severity: 'interrupt' } : {}),
    })
    return true
  }

  private run(m: Message, name: string, args: string): { text: string, interrupt?: boolean } | null {
    switch (name) {
      case 'remember': return this.remember(m, args)
      case 'forget': return this.forget(m, args)
      case 'memory': return this.memoryCommand(m, args)
      case 'pair': return this.pair(m, args)
      case 'pause':
        if (args !== '' && args !== 'all') return { text: 'Use /pause all.' }
        this.deps.pause(m.accountId)
        return { text: 'Paused. Nothing goes out and nothing new starts until you send /resume.', interrupt: true }
      case 'resume': {
        const blocked = this.deps.resumeBlocked?.() ?? null
        if (blocked !== null) return { text: blocked }
        this.deps.resume(m.accountId)
        return { text: 'Resumed. Held messages go out now, in order.' }
      }
      case 'quiet': return this.quiet(m, args)
      case 'sethome':
        this.setting(m.personId!, 'home_thread_id', m.threadId)
        return { text: 'This chat is now your home for alerts and digests.' }
      case 'platform': return this.platform(args)
      case 'wrong': return { text: this.deps.correction(m.threadId, args) }
      case 'teach': return { text: this.deps.lessons?.teach(args) ?? 'House rules are not available.' }
      case 'lessons': {
        const parsed = /^(keep|discard)\s+(\d{1,3})$/.exec(args)
        if (parsed) return { text: this.deps.lessons?.decide(Number(parsed[2]), parsed[1] as 'keep' | 'discard') ?? 'House rules are not available.' }
        return { text: args === '' ? this.deps.lessons?.list() ?? 'House rules are not available.' : 'Use /lessons, /lessons keep N or /lessons discard N.' }
      }
      case 'adopt': {
        const reply = this.deps.service?.adopt(args, m.threadId, `answer:${m.triggerId}`) ?? 'Sites are not available.'
        return reply === null ? null : { text: reply }
      }
      case 'sites': {
        const machines = this.deps.service?.machines?.list() ?? ''
        return { text: [this.deps.service?.sites() ?? 'Sites are not available.', ...machines === '' ? [] : [machines]].join('\n') }
      }
      case 'site': {
        const machine = this.deps.service?.machines?.command(args, m.threadId) ?? null
        if (machine !== null) return { text: machine }
        const parsed = /^remove\s+([a-z0-9][a-z0-9-]{0,39})$/.exec(args)
        return { text: parsed ? this.deps.service?.siteRemove(parsed[1]!) ?? 'Sites are not available.' : 'Use /site remove NAME, /site pair [as NAME], /site rename OLD NEW, /site revoke NAME, or /sites to list them.' }
      }
      case 'brain': {
        if (this.deps.service?.machines === undefined) return { text: 'Not available.' }
        const reply = this.deps.service.machines.brain(args, m.threadId)
        return reply === null ? null : { text: reply }
      }
      case 'watches': return { text: this.deps.service?.watches() ?? 'Watches are not available.' }
      case 'routines': return { text: this.deps.service?.routines() ?? 'Routines are not available.' }
      case 'watch':
      case 'routine': {
        const parsed = /^(on|off)\s+([a-z0-9][a-z0-9-]{0,62})$/.exec(args)
        if (!parsed) return { text: `Use /${name} on|off ID, or /${name}s to list them.` }
        const fn = name === 'watch' ? this.deps.service?.watchSwitch : this.deps.service?.routineSwitch
        return { text: fn?.(parsed[2]!, parsed[1] === 'on') ?? 'Not available.' }
      }
      case 'score': return { text: this.deps.lessons?.score() ?? 'The scorecard is not available.' }
      case 'standing': return { text: this.deps.lessons?.standing(args) ?? 'Standing answers are not available.' }
      case 'skills': return { text: this.deps.skills.list() }
      case 'skill': {
        const parsed = /^(pin|unpin|lock|unlock|rollback|restore)\s+(\S+)$/.exec(args)
        if (!parsed) return { text: 'Use /skill pin|unpin|lock|unlock|rollback|restore NAME, or /skills to list them.' }
        const [action, name] = [parsed[1]!, parsed[2]!]
        const rule = action === 'rollback' || action === 'restore' ? this.deps.lessons?.rule(name, action) ?? null : null
        if (rule !== null) return { text: rule }
        if (action === 'restore') return { text: `No suspended house rule ${name}. /lessons lists them.` }
        return { text: this.deps.skills.flag(name, action as 'pin' | 'unpin' | 'lock' | 'unlock' | 'rollback') }
      }
      case 'mode': {
        if (args === '') return { text: this.deps.rules.summary() }
        const parsed = /^(\S+)\s+(off|observe|auto)$/.exec(args)
        if (!parsed) return { text: 'Use /mode to list the rules, or /mode RULE off|observe|auto.' }
        return { text: this.deps.rules.setMode(parsed[1]!, parsed[2] as 'off' | 'observe' | 'auto', `owner:${m.accountId}`) }
      }
    }
    throw new Error(`unhandled command ${name}`)
  }

  private pair(m: Message, args: string): { text: string } {
    const parsed = /^([0-9A-Za-z]{4}-?[0-9A-Za-z]{4})\s+as\s+(.{1,60})$/i.exec(args)
    if (!parsed) return { text: 'Use /pair CODE as NAME (or "as me" for another account of yours).' }
    const code = parsed[1]!.toUpperCase().replace(/^(.{4})-?(.{4})$/, '$1-$2')
    const result = this.deps.identity.pair(code, m.accountId, parsed[2]!.trim())
    if (result.ok) return { text: `Paired ${result.accountId} as ${parsed[2]!.trim()}. They can talk to me now.` }
    const why = { 'not-owner': 'only an owner account can pair', 'unknown-code': 'no such code', 'expired': 'that code has expired', 'used': 'that code was already used' }[result.reason]
    return { text: `Not paired: ${why}.` }
  }

  private remember(m: Message, args: string): { text: string } {
    if (args === '') return { text: 'Use /remember followed by what to keep, e.g. /remember I prefer PowerShell.' }
    try {
      this.deps.memory.remember(m.personId!, args, { envelopeId: m.envelopeId, viaDesk: false })
      return { text: `Pinned: ${args}` }
    } catch (error) {
      return { text: `Not kept: ${error instanceof Error ? error.message : String(error)}.` }
    }
  }

  /** Step 1: show what matches and ask for Confirm. Nothing is deleted yet; returns null (the question is the reply). */
  private forget(m: Message, args: string): { text: string } | null {
    const plan = this.deps.memory.planForget(m.personId!, args)
    if (plan.factIds.length === 0 && plan.messageIds.length === 0) return { text: `I have nothing about "${args}" to forget.` }
    // The card lines that would drop, then every fact not on the card: an uncarded fact is deleted all the same.
    const card = this.deps.memory.card(m.personId!).filter(l => (l.factIds ?? [l.factId]).some(id => plan.factIds.includes(id)))
    const carded = new Set(card.flatMap(l => l.factIds ?? [l.factId]))
    const uncarded = plan.factIds.filter(id => !carded.has(id)).map(id => this.deps.db.prepare('SELECT text FROM mem_facts WHERE id = ?').get(id)?.text).filter(t => t !== undefined)
    const lines = [...card.map(l => l.text), ...uncarded.map(String)].map(t => `- ${t}`)
    const preview = lines.length > 8 ? [...lines.slice(0, 8), `- …and ${lines.length - 8} more`] : lines
    const text = [`Forget ${plan.factIds.length} fact(s) and ${plan.messageIds.length} message(s) matching all of: ${plan.terms.join(', ')}? This deletes them for good.`, ...preview].join('\n')
    const questionId = this.deps.ask({
      triggerId: m.triggerId, kind: 'question', text, allowText: false, timeoutSeconds: FORGET_TIMEOUT_SECONDS,
      options: [{ id: 'confirm', label: 'Forget' }, { id: 'cancel', label: 'Keep' }],
      idempotencyKey: `forget:${m.triggerId}`, answererPersonId: m.personId!,
    })
    this.deps.db.prepare('INSERT INTO forget_requests (question_id, person_id, trigger_id, terms, fact_ids, message_ids) VALUES (?, ?, ?, ?, ?, ?)')
      .run(questionId, m.personId!, m.triggerId, JSON.stringify(plan.terms), JSON.stringify(plan.factIds), JSON.stringify(plan.messageIds))
    return null
  }

  /** Step 2: a /forget question was answered. */
  private afterAnswer(buttonArgs: string): void {
    const questionId = buttonArgs.split(':')[1]!
    const request = this.deps.db.prepare('SELECT person_id, trigger_id, terms, fact_ids, message_ids FROM forget_requests WHERE question_id = ? AND done_at IS NULL').get(questionId)
    if (!request) return
    const status = this.deps.questions.status(questionId)
    this.deps.db.prepare('UPDATE forget_requests SET done_at = ? WHERE question_id = ?').run(this.deps.now().toISOString(), questionId)
    const trigger = this.message(String(request.trigger_id))
    let text = 'Kept everything.'
    if (status.option === 'confirm') {
      const plan: ForgetPlan = { terms: JSON.parse(String(request.terms)), factIds: JSON.parse(String(request.fact_ids)), messageIds: JSON.parse(String(request.message_ids)) }
      const done = this.deps.memory.forget(String(request.person_id), plan)
      text = `Forgotten: ${done.facts} fact(s) and ${done.messages} message(s). I won't learn it again unless you tell me to remember it.`
    }
    this.deps.send({ threadId: trigger.threadId, purpose: 'answer', text, replyToEnvelopeId: trigger.envelopeId, idempotencyKey: `forget-done:${questionId}` })
  }

  /** `/memory` reports; `/memory on|off` switches Level 1. */
  private memoryCommand(m: Message, args: string): { text: string } {
    if (args === 'on' || args === 'off') {
      this.deps.memoryLevel1.setEnabled(m.personId!, args === 'on')
      return { text: args === 'on'
        ? 'Memory Level 1 is on: after a conversation, your selected model reads it and notes what it learned about you. Its spend counts as memory. /memory off stops it.'
        : 'Memory Level 1 is off. I still keep and search what you say, with no model calls.' }
    }
    if (args !== '') return { text: 'Use /memory, /memory on or /memory off.' }
    const s = this.deps.memory.status(m.personId!)
    const l1 = this.deps.memoryLevel1.status(m.personId!)
    const lines = s.card.slice(0, 8).map(l => `- ${l.text}${l.kind === 'pinned' ? ' (pinned)' : ''}`)
    return {
      text: [
        `Memory: ${level(l1)}. ${s.pinned} pinned, ${s.stated} stated, ${s.derived} learned, ${s.messages} messages kept. Last capture: ${s.lastCapture ?? 'never'}.`,
        ...(l1.enabled ? [`Not yet read by Level 1: ${l1.backlog} message(s). Memory spend today: ${l1.todayPct.toFixed(3)} weekly-%.${lastRun(l1.lastRun)}`] : []),
        lines.length > 0 ? 'What I remember about you:' : 'I remember nothing about you yet.',
        ...lines,
      ].join('\n'),
    }
  }

  private quiet(m: Message, args: string): { text: string } {
    if (args === 'off') {
      this.setting(m.personId!, 'quiet_from', null)
      this.setting(m.personId!, 'quiet_to', null)
      return { text: 'Quiet hours off.' }
    }
    const window = parseQuietWindow(args)
    if (!window) return { text: 'Use /quiet HH:MM-HH:MM (e.g. /quiet 22:00-07:00) or /quiet off.' }
    this.setting(m.personId!, 'quiet_from', window.from)
    this.setting(m.personId!, 'quiet_to', window.to)
    return { text: `Quiet hours ${window.from}–${window.to}: I'll hold ordinary messages to you until they end.` }
  }

  private platform(args: string): { text: string } {
    const [verb, name] = args.split(/\s+/)
    if (verb === 'resume' && name) {
      return { text: this.deps.resumeAdapter(name) ? `Restarting ${name}.` : `${name} is not stopped (or not configured).` }
    }
    const lines = this.deps.adapters().map(a => `${a.platform}: ${a.state}`)
    return { text: lines.length > 0 ? lines.join('\n') : 'No platforms configured.' }
  }

  private setting(personId: string, column: 'quiet_from' | 'quiet_to' | 'home_thread_id', value: string | null): void {
    this.deps.db.prepare(`
      INSERT INTO person_settings (person_id, ${column}, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (person_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at
    `).run(personId, value, this.deps.now().toISOString())
    this.deps.ledger.append({ kind: 'person.setting', actor: personId, data: { [column]: value } })
  }

  private message(triggerId: string): Message {
    const row = this.deps.db.prepare(`
      SELECT t.trigger_id, t.envelope_id, t.thread_id, t.account_id, t.sender_class, th.kind, a.person_id, e.text, e.command_name, e.command_args
      FROM triggers t JOIN envelopes e ON e.envelope_id = t.envelope_id JOIN threads th ON th.thread_id = t.thread_id
      JOIN accounts a ON a.account_id = t.account_id WHERE t.trigger_id = ?
    `).get(triggerId)!
    return {
      triggerId,
      envelopeId: String(row.envelope_id),
      threadId: String(row.thread_id),
      threadKind: String(row.kind),
      accountId: String(row.account_id),
      personId: row.person_id === null ? null : String(row.person_id),
      senderClass: String(row.sender_class),
      text: String(row.text),
      command: row.command_name === null ? null : { name: String(row.command_name), args: String(row.command_args ?? '') },
    }
  }
}

function level(l1: ReturnType<MemoryLevel1['status']>): string {
  if (!l1.enabled) return 'Level 0 (no model calls; /memory on for Level 1)'
  if (l1.paused) return 'Level 0: Level 1 paused after repeated bad results (/memory on to retry)'
  return 'Level 1 (your selected model)'
}

function lastRun(run: ReturnType<MemoryLevel1['status']>['lastRun']): string {
  if (!run) return ''
  if (run.outcome === 'fallback') return ` Last run fell back to Level 0 (${run.at.slice(0, 16).replace('T', ' ')}Z): ${run.reason}.`
  return ` Last run: ${run.kind}, ${run.outcome} (${run.at.slice(0, 16).replace('T', ' ')}Z).`
}

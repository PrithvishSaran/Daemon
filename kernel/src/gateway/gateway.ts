import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AdapterState, DaemonPaths, GatewayAdapter, InboundEvent, PlatformChange, PlatformId, Policy, QuestionAsk } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import type { Ledger } from '../ledger.ts'
import type { Book } from '../book/book.ts'
import type { Capture } from '../learner/capture.ts'
import type { Maintenance } from '../learner/maintain.ts'
import { type EditProposal, Edits } from '../edits/edits.ts'
import { PolicyChanges } from '../policy/changes.ts'
import type { MemoryLevel1 } from '../memory/level1.ts'
import type { Memory } from '../memory/memory.ts'
import type { PolicyStore } from '../policy/store.ts'
import { Evals } from '../router/evals.ts'
import { Tickets } from '../tickets/tickets.ts'
import { type CommandDeps, KernelCommands } from './commands.ts'
import type { GatewayConfig } from './config.ts'
import { HostLink } from './host-link.ts'
import { Identity } from './identity.ts'
import { Intake } from './intake.ts'
import { Outbox, OutboxRefused } from './outbox.ts'
import { Platforms } from './platforms.ts'
import { Questions } from './questions.ts'
import { quietHours } from './quiet.ts'
import { OutboxSender } from './sender.ts'
import { TriggerGate } from './triggers.ts'

/**
 * The gateway as the kernel runs it: adapters feed intake; each stored Trigger is
 * gated at once; the gate's kernel-side effects (pairing replies, throttle alerts) go through the
 * outbox, which the clock drains. Explicit Triggers wait for the host to claim them.
 */
export class Gateway {
  readonly identity: Identity
  readonly intake: Intake
  readonly outbox: Outbox
  readonly hostLink: HostLink
  readonly questions: Questions
  readonly edits: Edits
  readonly policyChanges: PolicyChanges
  readonly platforms: Platforms
  readonly tickets: Tickets
  readonly evals: Evals
  private readonly db: DatabaseSync
  private readonly now: () => Date
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly paths: DaemonPaths
  private readonly adapters: Map<string, GatewayAdapter>
  private readonly triggers: TriggerGate
  private readonly sender: OutboxSender
  private readonly commands: KernelCommands
  private readonly adapterStates = new Map<string, string>()
  private readonly adapterRuns = new Map<string, { readonly abort: AbortController, readonly done: Promise<void> }>()
  private readonly abort = new AbortController()
  private readonly observers: ReadonlyArray<(envelopeId: string) => void>
  private ownerFileMtime = 0

  constructor(deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, paths: DaemonPaths, adapters: readonly GatewayAdapter[], now: () => Date
    /** Model-free readers of each stored message (Book rules, memory capture); called after the gate. */
    observers?: ReadonlyArray<(envelopeId: string) => void>
    memory: Memory
    memoryLevel1: MemoryLevel1
    book: Book
    /** `/wrong` queues the conversation for the learner. */
    capture?: Pick<Capture, 'correction'>
    /** `/skills` and `/skill pin|unpin|lock|unlock`. */
    skills?: Pick<Maintenance, 'list' | 'flag' | 'rollback'>
    /** Lesson cards, `/teach`, `/lessons` and house rules; `correction` binds a `/wrong` to the last result's Ticket. */
    /** Sites, watches, routines and their cards. */
    service?: CommandDeps['service']
    lessons?: CommandDeps['lessons'] & { readonly correction: (threadId: string, deskSessionId: string) => void, readonly shortEnabled: () => boolean }
    /** Builds a platform's adapter after a platform change (tests pass fakes); default: the real one from `gateway.yaml`. */
    buildAdapter?: (config: GatewayConfig, platform: PlatformId) => GatewayAdapter | null
  }) {
    this.db = deps.db
    this.observers = deps.observers ?? []
    this.now = deps.now
    this.hostLink = new HostLink(deps.db, deps.now)
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.paths = deps.paths
    this.adapters = new Map(deps.adapters.map(a => [a.platform, a]))
    this.identity = new Identity(deps.db, deps.ledger, deps.now)
    this.intake = new Intake({ db: deps.db, identity: this.identity, ledger: deps.ledger, rawDir: deps.paths.rawDir, receivedDir: deps.paths.receivedDir, now: deps.now })
    this.outbox = new Outbox(deps.db, deps.now, quietHours(deps.db, deps.now))
    this.questions = new Questions(deps.db, deps.ledger, deps.now)
    this.edits = new Edits(deps.db, deps.ledger, deps.paths.osHome, deps.now)
    this.policyChanges = new PolicyChanges({ db: deps.db, ledger: deps.ledger, store: deps.policy, now: deps.now })
    this.platforms = new Platforms({
      db: deps.db, ledger: deps.ledger, paths: deps.paths, now: deps.now,
      states: () => this.adapterStatus(), replace: (platform, adapter) => this.replaceAdapter(platform, adapter),
      ...deps.buildAdapter ? { build: deps.buildAdapter } : {},
    })
    this.tickets = new Tickets({
      db: deps.db, ledger: deps.ledger, policy: deps.policy, book: deps.book, outbox: this.outbox, paused: () => this.paused, now: deps.now,
      forbidden: [deps.paths.dshHome, deps.paths.handsRoot, join(homedir(), '.dsh')],
    })
    this.evals = new Evals({ db: deps.db, ledger: deps.ledger, policy: deps.policy, tickets: this.tickets, now: deps.now, ownerThread: () => this.ownerHomeThread() })
    this.triggers = new TriggerGate(deps.db, deps.now, threadId => this.tickets.liveOnThread(threadId))
    this.sender = new OutboxSender(this.outbox, this.adapters, this.abort.signal)
    this.commands = new KernelCommands({
      db: deps.db, ledger: deps.ledger, identity: this.identity, questions: this.questions, memory: deps.memory, memoryLevel1: deps.memoryLevel1, edits: this.edits, policyChanges: this.policyChanges, platforms: this.platforms, now: deps.now,
      send: draft => this.send(this.policy.current().policy, draft),
      ask: question => this.askInThread(question),
      pause: actor => this.pause(actor),
      resume: actor => this.resume(actor),
      resumeBlocked: () => this.resumeBlocked(),
      adapters: () => this.adapterStatus(),
      resumeAdapter: (platform) => {
        const adapter = this.adapters.get(platform)
        if (!adapter || !this.adapterStates.get(platform)?.startsWith('stopped')) return false
        this.startAdapter(adapter)
        return true
      },
      rules: { summary: () => this.evals.summary(), setMode: (ruleId, mode, actor) => this.evals.setMode(ruleId, mode, actor) },
      skills: {
        list: () => deps.skills?.list() ?? 'The skill library is not available.',
        flag: (name, action) => (action === 'rollback' ? deps.skills?.rollback(name) : deps.skills?.flag(name, action)) ?? 'The skill library is not available.',
      },
      correction: (threadId, note) => {
        const desk = this.db.prepare('SELECT session_id FROM desk_bindings WHERE thread_id = ? ORDER BY last_message_at DESC LIMIT 1').get(threadId)
        if (!desk) return 'There is no conversation here to learn from yet.'
        deps.lessons?.correction(threadId, String(desk.session_id))
        if (!deps.capture?.correction(String(desk.session_id), note)) return 'Learning is off, so nothing is captured. The owner turns it on with Policy learner.short.enabled or learner.enabled.'
        if (deps.lessons?.shortEnabled()) return 'Noted. I\'ll come back with what I take from it.'
        return 'Noted. The learner will look at this conversation; a lesson only takes effect if replays prove it.'
      },
      ...deps.lessons ? { lessons: deps.lessons } : {},
      ...deps.service ? { service: deps.service } : {},
    })
  }

  /** Boot: owner accounts, outbox crash recovery, replay of Triggers the gate never saw, then adapters. */
  start(): void {
    this.refreshOwnerFile()
    // An adapter only the owner can reach (the panel's chat) vouches for its accounts.
    const vouched = [...this.adapters.values()].flatMap(a => a.ownerAccounts ?? [])
    if (vouched.length > 0) this.identity.linkOwnerAccounts(vouched, 'adapter')
    this.outbox.recoverAfterCrash(this.settings().outbox)
    for (const triggerId of this.triggers.undecided()) {
      this.gateSafely(triggerId)
      this.observe(this.envelopeOf(triggerId))
    }
    for (const adapter of this.adapters.values()) this.startAdapter(adapter)
    void this.drain()
  }

  stop(): void {
    this.abort.abort()
  }

  /** Runs one adapter; a stop (auth failure) is recorded, alerted once, and re-armed by `/platform resume`. */
  private startAdapter(adapter: GatewayAdapter): void {
    this.adapterStates.set(adapter.platform, 'running')
    const abort = new AbortController()
    const signal = AbortSignal.any([this.abort.signal, abort.signal])
    const done = adapter.start(event => this.receive(event), signal, this.adapterState(adapter.platform)).catch((error: unknown) => {
      if (signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      this.adapterStates.set(adapter.platform, `stopped (${message.slice(0, 120)})`)
      this.ledger.append({ kind: 'adapter.stopped', actor: 'kernel', subject: adapter.platform, data: { error: message.slice(0, 500) } })
      this.alertOwner(`adapter-stopped:${adapter.platform}:${this.now().toISOString().slice(0, 13)}`, `The ${adapter.platform} connection stopped: ${message.slice(0, 200)}. Send /platform resume ${adapter.platform} once it is fixed.`, adapter.platform)
    })
    this.adapterRuns.set(adapter.platform, { abort, done })
  }

  /**
   * Swaps one platform's adapter while the kernel runs (a platform change from the panel or an
   * owner's Apply): the old one is stopped and given up to 10 s to let go of its connection, then
   * the new one starts; `null` leaves the platform off. Outbox items for it meanwhile fail and retry
   * on the outbox's backoff.
   */
  async replaceAdapter(platform: string, adapter: GatewayAdapter | null): Promise<void> {
    const run = this.adapterRuns.get(platform)
    if (run) {
      run.abort.abort()
      await Promise.race([run.done, new Promise(resolve => setTimeout(resolve, 10_000).unref())])
      this.adapterRuns.delete(platform)
    }
    this.adapters.delete(platform)
    this.adapterStates.delete(platform)
    if (this.abort.signal.aborted || adapter === null) return
    this.adapters.set(platform, adapter)
    this.startAdapter(adapter)
    void this.drain()
  }

  /**
   * `propose_edit` from the owner's Desk: the request's one `result` item, with the
   * patch attached and Apply / Discard buttons, stored in the same transaction as the edit.
   */
  proposeEdit(proposal: EditProposal): { editId: string } {
    const result = transaction(this.db, () => {
      const edit = this.edits.propose(proposal, this.settings().edits.editableRepos)
      const name = `${edit.editId}-${proposal.path.split('/').at(-1)}.patch`
      const { itemId } = this.outbox.enqueue({
        threadId: edit.threadId, purpose: 'result', text: edit.text, buttons: edit.buttons,
        replyToEnvelopeId: edit.envelopeId, idempotencyKey: `result:${proposal.triggerId}`,
      }, this.settings(), this.paused, [{ path: edit.patchPath, name }])
      this.edits.linkOutboxItem(edit.editId, itemId)
      return { editId: edit.editId }
    })
    void this.drain()
    return result
  }

  /** `config_change` from the owner's Desk: the request's one `result` item, with every changed setting and Apply / Discard buttons. */
  proposePolicyChange(input: { triggerId: string, patch: Record<string, unknown>, summary: string }): { changeId: string } {
    const result = transaction(this.db, () => {
      const change = this.policyChanges.propose(input)
      const { itemId } = this.outbox.enqueue({
        threadId: change.threadId, purpose: 'result', text: change.text, buttons: change.buttons,
        replyToEnvelopeId: change.envelopeId, idempotencyKey: `result:${input.triggerId}`,
      }, this.settings(), this.paused)
      this.policyChanges.linkOutboxItem(change.changeId, itemId)
      return { changeId: change.changeId }
    })
    void this.drain()
    return result
  }

  /** A chat platform change from the owner's Desk: the request's one `result` item, with every changed value and Apply / Discard buttons. */
  proposePlatformChange(input: { triggerId: string, change: PlatformChange, summary: string }): { changeId: string } {
    const change = this.platforms.propose(input)
    this.outbox.enqueue({
      threadId: change.threadId, purpose: 'result', text: change.text, buttons: change.buttons,
      replyToEnvelopeId: change.envelopeId, idempotencyKey: `result:${input.triggerId}`,
    }, this.settings(), this.paused)
    void this.drain()
    return { changeId: change.changeId }
  }

  /** A host answerer's question: stored and sent with its buttons in one transaction. */
  askQuestion(ask: QuestionAsk): { questionId: string } {
    const answerer = ask.kind === 'approval' ? this.identity.ownerPerson() : this.identity.personOfTrigger(ask.triggerId)
    return { questionId: this.askInThread({ ...ask, answererPersonId: answerer }) }
  }

  /** Stores a question and sends it with its buttons, in one transaction; the kernel's own questions use this too. */
  askInThread(ask: QuestionAsk & { answererPersonId: string }): string {
    const questionId = transaction(this.db, () => {
      const trigger = this.db.prepare('SELECT thread_id, envelope_id FROM triggers WHERE trigger_id = ?').get(ask.triggerId)
      if (!trigger) throw new Error(`no trigger ${ask.triggerId}`)
      const opened = this.questions.open({ ...ask, threadId: String(trigger.thread_id) }, ask.answererPersonId)
      const { itemId } = this.outbox.enqueue({
        threadId: String(trigger.thread_id), purpose: 'question', text: ask.text, buttons: opened.buttons,
        replyToEnvelopeId: String(trigger.envelope_id), idempotencyKey: ask.idempotencyKey,
      }, this.settings(), this.paused)
      this.questions.linkOutboxItem(opened.questionId, itemId)
      return opened.questionId
    })
    void this.drain()
    return questionId
  }

  /** Called by the clock. */
  tick(): void {
    this.refreshOwnerFile()
    this.sendRestartAcks()
    this.offerDiscordServers()
    void this.drain()
  }

  /** Asks the owner, once per server, whether to trust a Discord server the bot was added to. */
  private offerDiscordServers(): void {
    const offers = this.platforms.serverOffers()
    if (offers.length === 0) return
    const reached = offers.every(o => this.tellOwner({ purpose: 'question', text: o.text, buttons: o.buttons, idempotencyKey: o.key }))
    if (reached) this.platforms.serversOffered()
  }

  /** `gateway.enqueue` from the host: the Desk's only way to send. */
  enqueueFromHost(draft: Parameters<Outbox['enqueue']>[0]): { itemId: string } {
    const result = this.outbox.enqueue(draft, this.settings(), this.paused)
    void this.drain()
    return result
  }

  /**
   * While the host is down, an explicit message gets one host-code ack with an answer time. It uses
   * the request's ack key, so it counts as the single ack.
   */
  private sendRestartAcks(): void {
    const { host } = this.settings()
    if (this.hostLink.hostUp(host.silentAfterSeconds)) return
    const policy = this.policy.current().policy
    const eta = new Date(this.now().getTime() + host.restartEtaMinutes * 60_000)
      .toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    for (const waiting of this.hostLink.waitingUnclaimed(host.restartAckAfterSeconds)) {
      this.send(policy, {
        threadId: waiting.threadId,
        purpose: 'ack',
        text: `Got it. The agent is restarting; I'll answer by ≈${eta}.`,
        replyToEnvelopeId: waiting.envelopeId,
        idempotencyKey: `ack:${waiting.triggerId}`,
      })
    }
  }

  /**
   * An adapter's inbound event. Nothing is thrown back into the adapter: that would stop its platform
   * (or, inside a socket listener, end the kernel) and the same message would do it again on the next
   * catch-up. An event the gateway cannot take is recorded and skipped.
   */
  receive(event: InboundEvent): void {
    try {
      this.take(event)
    } catch (error) {
      this.ledger.append({ kind: 'intake.refused', actor: 'kernel', subject: typeof event?.platform === 'string' ? event.platform.slice(0, 64) : 'unknown', data: { error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) } })
    }
  }

  private take(event: InboundEvent): void {
    const settings = this.settings()
    const result = this.intake.accept(event, settings)
    if (result.status === 'stored') {
      this.gateSafely(result.triggerId)
      this.observe(result.envelopeId)
    }
    if (result.status === 'throttled' && result.firstThrottle) {
      this.alertOwner(`throttle:${result.envelopeId}`, `Throttled ${result.accountId}: over ${settings.floodPerMinute} messages a minute. Everything is stored; one message a minute reaches the gate.`)
    }
    void this.drain()
  }

  get paused(): boolean {
    return this.db.prepare("SELECT value FROM kernel_state WHERE key = 'paused'").get()?.value === 'true'
  }

  /** Kill switch: hold the outbox and make the gate return `hold`. */
  pause(actor: string): void {
    this.db.prepare("INSERT INTO kernel_state (key, value) VALUES ('paused', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'").run()
    this.outbox.holdAll()
    this.ledger.append({ kind: 'kernel.paused', actor })
  }

  /** Why resuming must wait (a moved brain in another time zone), or null. Set by the kernel. */
  resumeBlocked: () => string | null = () => null

  /** Resume: release held messages in order and re-gate held Triggers. */
  resume(actor: string): void {
    if (this.resumeBlocked() !== null) return
    this.db.prepare("DELETE FROM kernel_state WHERE key = 'paused'").run()
    this.outbox.resumeAll()
    this.db.prepare("UPDATE triggers SET gate_result = NULL, gate_row = NULL, decided_at = NULL WHERE gate_result = 'hold'").run()
    for (const triggerId of this.triggers.undecided()) this.gateSafely(triggerId)
    this.ledger.append({ kind: 'kernel.resumed', actor })
    void this.drain()
  }

  /** An observer failure is recorded and never stops intake. */
  private observe(envelopeId: string): void {
    for (const observer of this.observers) {
      try {
        observer(envelopeId)
      } catch (error) {
        this.ledger.append({ kind: 'gateway.observer-failed', actor: 'kernel', subject: envelopeId, data: { error: String(error).slice(0, 500) } })
      }
    }
  }

  private envelopeOf(triggerId: string): string {
    return String(this.db.prepare('SELECT envelope_id FROM triggers WHERE trigger_id = ?').get(triggerId)!.envelope_id)
  }

  /**
   * A handler that throws (a command, a press) rolls its transaction back and leaves the Trigger
   * undecided, so the next boot gates it again. It is recorded and told once; it never stops the
   * adapter that delivered it, nor the boot.
   */
  private gateSafely(triggerId: string): void {
    try {
      this.gateTrigger(triggerId)
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300)
      this.ledger.append({ kind: 'gate.failed', actor: 'kernel', subject: triggerId, data: { error: message } })
      this.alertOwner(`gate-failed:${triggerId}`, `I could not handle a message (${message.slice(0, 160)}). It is kept and tried again at my next start.`)
    }
  }

  private gateTrigger(triggerId: string): void {
    const { revision, policy } = this.policy.current()
    const gated = transaction(this.db, () => {
      const decided = this.triggers.run(triggerId, { policy: policy.gateway.gate, policyRevision: revision, paused: this.paused })
      // Kernel commands, button presses and answers to open questions are settled here, in the same
      // transaction as the gate, so the host never sees them.
      if (decided?.decision.result === 'explicit' && this.commands.intercept(triggerId)) this.hostLink.consume(triggerId)
      // Rows 4 and 6: a follow-up goes to the live Ticket's inbox, with no Eval and no new authority.
      if (decided?.decision.result === 'follow-up' && decided.ticketId !== null) this.followUp(decided.ticketId, triggerId)
      // The evaluation lane: the Router judges it against the owner's rules.
      if (decided?.decision.result === 'inferred') this.evals.open(triggerId, revision, policy)
      return decided
    })
    if (gated?.decision.result !== 'pair') return
    const { pairing } = policy.gateway
    const code = this.identity.issuePairingCode(gated.trigger.accountId, pairing.codeTtlMinutes, pairing.maxCodesPerDay)
    if (!code) return
    this.send(policy, {
      threadId: gated.trigger.threadId,
      purpose: 'pairing',
      text: `Hi! I only talk with people my owner has approved. To ask for access, send my owner this code: ${code} (valid for ${pairing.codeTtlMinutes} minutes). If this is my owner's own account: press "This is me" under Settings > Daemon in daemon's app, or send /pair ${code} as me from a chat I already know you in.`,
      idempotencyKey: `pairing:${code}`,
    })
  }

  private followUp(ticketId: string, triggerId: string): void {
    const row = this.db.prepare(`
      SELECT e.text, t.sender_class, a.person_id, a.account_id FROM triggers t
      JOIN envelopes e ON e.envelope_id = t.envelope_id JOIN accounts a ON a.account_id = t.account_id WHERE t.trigger_id = ?
    `).get(triggerId)!
    if (String(row.text).trim() === '') return
    const actor = row.person_id === null ? `${String(row.sender_class)}:${String(row.account_id)}` : `${String(row.sender_class)}:${String(row.person_id)}`
    this.tickets.note(ticketId, {
      actor, text: String(row.text), sourceTriggerId: triggerId,
      ...row.person_id === null ? {} : { fromPersonId: String(row.person_id) },
    })
  }

  /** The running adapter for a platform, if any (the panel's chat posts through `web`). */
  adapter(platform: string): GatewayAdapter | undefined {
    return this.adapters.get(platform)
  }

  /** Each adapter and its state (`running`, `not started`, `stopped (…)`). */
  adapterStatus(): Array<{ platform: string, state: string }> {
    return [...this.adapters.keys()].map(platform => ({ platform, state: this.adapterStates.get(platform) ?? 'not started' }))
  }

  /** Where unprompted owner messages go: the owner's `/sethome` Thread, else their latest direct chat. */
  ownerHomeThread(): string | null {
    const owner = this.db.prepare("SELECT person_id FROM persons WHERE class = 'owner' LIMIT 1").get()
    return owner ? this.homeThread(String(owner.person_id)) : null
  }

  /** A Person's `/sethome` Thread, else their latest direct chat; null when they have neither. */
  homeThread(personId: string): string | null {
    const home = this.db.prepare('SELECT home_thread_id FROM person_settings WHERE person_id = ? AND home_thread_id IS NOT NULL').get(personId)
    if (home) return String(home.home_thread_id)
    const dm = this.db.prepare(`
      SELECT e.thread_id FROM envelopes e JOIN accounts a ON a.account_id = e.account_id
      JOIN threads t ON t.thread_id = e.thread_id WHERE a.person_id = ? AND t.kind = 'dm' ORDER BY e.received_at DESC LIMIT 1
    `).get(personId)
    return dm ? String(dm.thread_id) : null
  }

  /** An unprompted message to the owner's home Thread (watches, the weekly report); a repeated key is dropped. */
  tellOwner(draft: Omit<Parameters<Outbox['enqueue']>[0], 'threadId'>): boolean {
    const threadId = this.ownerHomeThread()
    if (threadId === null) return false
    this.send(this.policy.current().policy, { ...draft, threadId })
    void this.drain()
    return true
  }

  /** A host-or-kernel item with files attached (a proposed routine or watch file). */
  enqueueWithFiles(draft: Parameters<Outbox['enqueue']>[0], attachments: Parameters<Outbox['enqueue']>[3]): { itemId: string } {
    const result = this.outbox.enqueue(draft, this.settings(), this.paused, attachments)
    void this.drain()
    return result
  }

  /** An `alert` to the owner (budget pauses, failures); one per key, ever. */
  alert(key: string, text: string): void {
    this.alertOwner(key, text)
  }

  /**
   * An owner alert goes to the owner's most recent direct-message Thread, preferring a platform
   * other than `avoidPlatform` (the one that just failed).
   */
  private alertOwner(key: string, text: string, avoidPlatform?: string): void {
    const chosen = this.db.prepare(`
      SELECT s.home_thread_id FROM person_settings s JOIN persons p ON p.person_id = s.person_id
      JOIN threads t ON t.thread_id = s.home_thread_id
      WHERE p.class = 'owner' AND t.platform != :avoid
    `).get({ avoid: avoidPlatform ?? '' })
    if (chosen) {
      this.send(this.policy.current().policy, { threadId: String(chosen.home_thread_id), purpose: 'alert', text, idempotencyKey: key })
      return
    }
    const home = this.db.prepare(`
      SELECT e.thread_id FROM envelopes e
      JOIN accounts a ON a.account_id = e.account_id JOIN persons p ON p.person_id = a.person_id
      JOIN threads t ON t.thread_id = e.thread_id
      WHERE p.class = 'owner' AND t.kind = 'dm'
      ORDER BY (t.platform = :avoid), e.received_at DESC LIMIT 1
    `).get({ avoid: avoidPlatform ?? '' })
    if (!home) return
    this.send(this.policy.current().policy, { threadId: String(home.thread_id), purpose: 'alert', text, idempotencyKey: key })
  }

  private send(policy: Policy, draft: Parameters<Outbox['enqueue']>[0]): void {
    try {
      this.outbox.enqueue(draft, policy.gateway, this.paused)
    } catch (error) {
      if (!(error instanceof OutboxRefused && error.code === 'duplicate')) throw error
    }
  }

  private async drain(): Promise<void> {
    await this.sender.drain(this.settings().outbox)
  }

  private settings(): Policy['gateway'] {
    return this.policy.current().policy.gateway
  }

  private adapterState(platform: string): AdapterState {
    const key = (name: string) => `adapter:${platform}:${name}`
    return {
      get: name => {
        const row = this.db.prepare('SELECT value FROM kernel_state WHERE key = ?').get(key(name))
        return row ? String(row.value) : undefined
      },
      set: (name, value) => {
        this.db.prepare('INSERT INTO kernel_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key(name), value)
      },
    }
  }

  private refreshOwnerFile(): void {
    if (!existsSync(this.paths.ownerFile)) return
    const mtime = statSync(this.paths.ownerFile).mtimeMs
    if (mtime === this.ownerFileMtime) return
    this.ownerFileMtime = mtime
    try {
      this.identity.applyOwnerFile(this.paths.ownerFile)
    } catch (error) {
      this.ledger.append({ kind: 'identity.owner-file-invalid', actor: 'kernel', data: { error: String(error).slice(0, 500) } })
    }
  }
}

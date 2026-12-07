import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { type CandidateDraft, type DaemonPaths, type GatewayAdapter, type PlatformId, handsPaths, loadInstall, newKey } from '@daemon/contract'
import type { Server } from 'node:net'
import { Book } from './book/book.ts'
import { QuotaLearner } from './budget/learner.ts'
import { BrokerScales, recordReading } from './budget/broker-scales.ts'
import { BudgetMeter } from './budget/meter.ts'
import { Clock } from './clock.ts'
import { DeskRouter } from './gateway/desk-router.ts'
import { Baton } from './hands/baton.ts'
import { startBatonServer } from './hands/baton-http.ts'
import { listenRemembered } from './hands/ports.ts'
import { Runs } from './hands/runs.ts'
import { Bearers } from './hands/bearers.ts'
import { EgressProxy } from './hands/proxy.ts'
import { WatchBearers } from './hands/watch-bearers.ts'
import { Routines } from './routines/routines.ts'
import { consoleBoard } from './console/board.ts'
import { consoleLearning } from './console/learning.ts'
import { consoleRuns } from './console/runs.ts'
import { panelState } from './panel/state.ts'
import { panelTrace } from './panel/trace.ts'
import { Digests } from './gateway/digest.ts'
import { Campaign } from './tickets/campaign.ts'
import { Checks } from './tickets/checks.ts'
import { HumanGate } from './tickets/human-gate.ts'
import { fit } from './tickets/legs.ts'
import { type ResultFiles, resultFiles } from './tickets/result-files.ts'
import { checkSent, placeSent, pruneOlder, sentNote, stageSent, unchangedSent } from './tickets/sent-files.ts'
import { StandingAnswers } from './tickets/standing.ts'
import { TicketRefused } from './tickets/tickets.ts'
import { LegOutcomes } from './tickets/legs.ts'
import { Gateway } from './gateway/gateway.ts'
import { loadMigrations, migrate } from './db/migrate.ts'
import { openWriter, transaction } from './db/open-writer.ts'
import { Ledger } from './ledger.ts'
import { Dream } from './memory/dream.ts'
import { MemoryLevel1 } from './memory/level1.ts'
import { Memory } from './memory/memory.ts'
import { loadOrCreateOsConfig } from './os-yaml.ts'
import { applyPolicyInbox } from './policy/inbox.ts'
import { PolicyStore } from './policy/store.ts'
import { recordQuotaScales } from './quota.ts'
import { RulesFile } from './router/rules.ts'
import { LearnerStore } from './learner/store.ts'
import { Capture } from './learner/capture.ts'
import { Replays } from './learner/replays.ts'
import { Library } from './learner/library.ts'
import { Consolidate } from './learner/consolidate.ts'
import { LearningModeAsk } from './learner/mode-ask.ts'
import { Maintenance } from './learner/maintain.ts'
import { recordGate } from './evolve/gate.ts'
import { Evolve } from './evolve/search.ts'
import { at as policyAt } from './policy/changes.ts'
import { Scorecard } from './scorecard.ts'
import { Backups } from './backup.ts'
import { readCredential } from './credentials.ts'
import { type GatewayConfig, loadGatewayConfig } from './gateway/config.ts'
import { SelfWork } from './selfwork.ts'
import { Adoption } from './sites/adopt.ts'
import { FileProposals } from './watches/proposals.ts'
import { measureSelf } from './watches/self.ts'
import { BootAuditCheck, auditAlert, runAuditCli } from './watches/self-audit.ts'
import { completeTripwire, latestTripwire, requestTripwire, tripwireFailures } from './watches/tripwire.ts'
import { openThenTicket } from './watches/then.ts'
import { Watches } from './watches/watches.ts'
import { selfStatus } from './self-status.ts'
import { Briefs } from './sites/brief.ts'
import { LessonCards } from './rules/cards.ts'
import { bindCorrection, itemOfMessage, recordReaction } from './rules/feedback.ts'
import { proposeRule } from './rules/propose.ts'
import { HouseRules } from './rules/rules.ts'
import { teach } from './rules/teach.ts'
import { type SiteRow, Sites } from './sites/sites.ts'
import { NotBrainError, assertBrainRole, deployment, ensureDeployment, seal, sealOf, sealedMessage } from './brain/deployment.ts'
import { applyStaged } from './brain/bundle.ts'
import { handover } from './brain/handover.ts'
import { finishImport, resumeBlocked } from './brain/import.ts'
import { LinkHub } from './link/hub.ts'
import { INSTALL_HANDS, Machines, offlineText } from './link/machines.ts'
import { Pairings } from './link/pairing.ts'
import { listenSitesPipe } from './link/sites-pipe.ts'
import { type Handlers, RpcEndpoint } from './rpc/server.ts'

export interface KernelOptions {
  readonly paths: DaemonPaths
  readonly adapters?: readonly GatewayAdapter[]
  readonly tickMs?: number
  readonly now?: () => Date
  /** Learn the quota scale from this home's Codex logs on the clock (production only: tests use fixed scales). */
  readonly quotaLearner?: { readonly codexHome: string }
  /** The hands boot audit's CLI for the `boot-audit` self-watch (production only). */
  readonly bootAudit?: { readonly cli: string }
  /** A site showed that a newer brain exists and this kernel sealed itself; production exits. */
  readonly onSealed?: () => void
  /** Builds a platform's adapter after a platform change; tests pass fakes. */
  readonly buildAdapter?: (config: GatewayConfig, platform: PlatformId) => GatewayAdapter | null
}

export interface RunningKernel {
  readonly paths: DaemonPaths
  readonly gateway: Gateway
  readonly memory: Memory
  readonly budget: BudgetMeter
  readonly baton: Baton
  readonly clock: Clock
  /** The link hub, when `install.yaml` names a listener; its port (tests listen on port 0). */
  readonly link: { readonly hub: LinkHub, readonly port: number } | null
  stop(): Promise<void>
}

/**
 * Boots the kernel: bind the pipe (singleton per home), open and migrate `os.db`, seed Policy, start
 * the clock, then accept authenticated RPC with a fresh per-boot key.
 */
export async function startKernel(options: KernelOptions): Promise<RunningKernel> {
  const { paths } = options
  const now = options.now ?? (() => new Date())
  assertBrainRole(paths)
  mkdirSync(paths.kernelDir, { recursive: true })

  const endpoint = await RpcEndpoint.listen(paths.pipeName)
  // A bundle staged by `daemon brain import` is applied here, before os.db is opened.
  const imported = applyStaged(paths, now())
  const db = openWriter(paths.dbPath)
  // A handover bundle's snapshot was taken after its seal: that seal is the old machine's, not this one's.
  if (imported !== null && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deployment'").get() !== undefined) {
    db.prepare('UPDATE deployment SET sealed_at = NULL, sealed_for_epoch = NULL WHERE one = 1').run()
  }
  const sealed = sealOf(db)
  if (sealed !== null) {
    db.close()
    await endpoint.close()
    throw new NotBrainError(sealedMessage(sealed))
  }
  const schemaVersion = migrate(db, loadMigrations(), now)
  const osConfig = loadOrCreateOsConfig(paths.osYaml, now())
  const ledger = new Ledger(db, now)
  ensureDeployment(db, ledger, now())
  const policy = new PolicyStore(db, ledger, now)
  policy.ensureSeeded()
  if (imported !== null) finishImport({ db, ledger, policy, now }, imported)

  const book = new Book(db, ledger, now)
  const memory = new Memory(db, ledger, now)
  const memoryL1 = new MemoryLevel1({ db, ledger, memory, policy, now })
  const dream = new Dream({ db, ledger, memory, level1: memoryL1, now })
  const capture = new Capture({ db, ledger, policy, now })
  const library = new Library({ dir: join(paths.osHome, 'library'), publishDir: join(paths.handsRoot, 'library'), db, ledger, now })
  const maintenance = new Maintenance({ db, policy, library, now })
  const sites = new Sites({ db, ledger, policy, now, installId: osConfig.installId })
  // Rules and cards speak through the gateway built next; their callbacks run only after boot.
  const standingRef = () => standing
  const scorecardRef = () => scorecard
  const houseRules = new HouseRules({ db, ledger, policy, now, digest: (text, key) => ownerDigest(text, key) })
  const cards = new LessonCards({ db, ledger, policy, rules: houseRules, now, send: draft => gateway.enqueueFromHost(draft), homeThread: () => gateway.ownerHomeThread() })
  const gateway: Gateway = new Gateway({
    db, ledger, policy, paths, adapters: options.adapters ?? [], ...options.buildAdapter ? { buildAdapter: options.buildAdapter } : {}, now, memory, memoryLevel1: memoryL1, book, capture, skills: maintenance,
    observers: [envelopeId => book.captureEnvelope(envelopeId), envelopeId => memory.captureEnvelope(envelopeId)],
    service: {
      press: (args, senderClass, actor, threadId) => {
        const file = proposals.press(args, senderClass, actor)
        if (file !== null) return file === 'ignored' ? file : file.text
        return adoption.press(args, senderClass, actor, threadId) ?? selfWork.press(args, senderClass, actor) ?? learningAsk.press(args, senderClass, actor)
      },
      adopt: (args, threadId, key) => {
        const m = /^(\S.*?)(?:\s+as\s+([a-z0-9][a-z0-9-]{0,39}))?$/.exec(args.trim())
        if (!m) return 'Use /adopt <folder> [as <name>], or /adopt <machine>:<folder> for a folder another machine offers.'
        const remote = offeredFolder(m[1]!)
        if (remote !== null) {
          if ('refused' in remote) return `Not adopted: ${remote.refused}.`
          adoption.adoptRemote({ site: remote, ...m[2] ? { name: m[2] } : {}, threadId, key })
          return null
        }
        try {
          adoption.adopt({ folder: m[1]!.replace(/^["']|["']$/g, ''), ...m[2] ? { name: m[2] } : {}, threadId, key })
          return null
        } catch (error) {
          return `Not adopted: ${error instanceof Error ? error.message : String(error)}`
        }
      },
      sites: () => adoption.list(),
      siteRemove: name => adoption.remove(name),
      machines: {
        command: (args, threadId) => machines.command(args, threadId),
        list: () => machines.list(),
        brain: (args, threadId) => {
          if (args === '') {
            // The import report speaks of the paused state after a move; once resumed it is history.
            const report = gateway.paused ? db.prepare("SELECT value FROM kernel_state WHERE key = 'import_report'").get()?.value : undefined
            return [machines.status(), ...report === undefined ? [] : [String(report)]].join('\n')
          }
          if (args !== 'handover') return 'Use /brain or /brain handover.'
          void handover({ db, ledger, gateway, paths, now, schema: schemaVersion, threadId, done: () => options.onSealed?.() })
            .catch((error: unknown) => ledger.append({ kind: 'brain.handover-failed', actor: 'kernel', data: { error: String(error).slice(0, 400) } }))
          return null
        },
      },
      watches: () => watches.list(),
      watchSwitch: (id, on) => watches.switch(id, on),
      routines: () => routines.list(),
      routineSwitch: (id, on) => routines.switch(id, on, now()),
    },
    lessons: {
      press: (args, senderClass, actor) => cards.press(args, senderClass, actor),
      teach: args => teach(args, { rules: houseRules, cards, sites, maxTrial: policy.current().policy.learner.short.maxTrial }),
      list: () => cards.lessons(),
      decide: (index, action) => cards.decideByIndex(index, action),
      rule: (name, action) => (action === 'restore' ? houseRules.restore(name) : houseRules.rollback(name)),
      correction: (threadId, burst) => void bindCorrection(db, now(), policy.current().policy.learner.short.correctionHours, threadId, burst),
      shortEnabled: () => policy.current().policy.learner.short.enabled,
      score: () => scorecardRef().render(),
      reaction: (threadId, platformMessageId, value) => {
        if (!policy.current().policy.learner.short.reactions) return
        const itemId = itemOfMessage(db, threadId, platformMessageId)
        if (itemId === null) return void ledger.append({ kind: 'feedback.refused', actor: 'owner', subject: platformMessageId, data: { reason: 'not a message of daemon' } })
        const { ticketId, burst } = recordReaction(db, now(), itemId, value)
        ledger.append({ kind: 'feedback.reaction', actor: 'owner', subject: itemId, data: { value, ticketId, burst } })
        if (value !== 'down') return
        const note = '(the owner reacted 👎 to this message)'
        if (ticketId !== null) capture.ticketCorrection(ticketId, note)
        else if (burst !== null) capture.correction(burst, note)
      },
      standing: (args) => {
        const remove = /^remove\s+(\d{1,3})$/.exec(args)
        return remove ? standingRef().remove(Number(remove[1])) : args === '' ? standingRef().list() : 'Use /standing or /standing remove N.'
      },
    },
  })
  policy.onRevision((from, to) => gateway.evals.policyChanged(from, to))
  gateway.resumeBlocked = () => resumeBlocked(db)
  // A moved brain starts paused until the owner has read the import report.
  if (imported !== null) gateway.pause('kernel:import')
  const learnStore = new LearnerStore({ db, ledger, policy, now, cards })
  const replays = new Replays({ db, ledger, policy, now })
  const budget = new BudgetMeter({ db, ledger, policy, tickets: gateway.tickets, alert: (key, text) => gateway.alert(key, text), now })
  const ownerDigest = (text: string, key: string): void => {
    const threadId = gateway.ownerHomeThread()
    if (threadId === null) return
    gateway.enqueueFromHost({ threadId, purpose: 'result', severity: 'digest', text, idempotencyKey: key })
  }
  const consolidate = new Consolidate({
    db, ledger, policy, library, now, maintenance, learningSpent: () => budget.daySpent().byRole.learner?.pct ?? 0, digest: ownerDigest,
  })
  const learnDir = join(paths.osHome, 'learn')
  const evolve = new Evolve({
    db, ledger, policy, library, now, digest: ownerDigest,
    evaluatorRoot: () => join(policy.current().policy.learner.evalDir ?? join(learnDir, 'eval'), 'evolve'),
    forbidden: () => [paths.handsRoot, library.dir, join(learnDir, 'replays')],
  })
  const bearers = new Bearers(db, gateway.tickets, now)
  const campaign = new Campaign(db, now)
  const baton = new Baton({ db, ledger, tickets: gateway.tickets, campaign, resetAfter: () => policy.current().policy.tickets.resetAfterCompactions, now })
  // Files sent with a request reach work on this machine only: a linked machine's worker cannot see the brain's disk.
  const sentStores = { received: paths.receivedDir, uploads: join(paths.dshHome, 'attachments') }
  const sentDir = join(paths.osHome, 'sent')
  const RECEIVED_DAYS = 30
  const handOverSent = (ticketId: string, files: ReturnType<typeof checkSent>): void => {
    const site = sites.execSite(ticketId)
    if (!sites.isLocal(site)) throw new TicketRefused('bad-files', `the files you sent are on this machine, and work on ${site.name} cannot see them; send that work without files, or ask for the work here`)
    const names = stageSent(sentDir, ticketId, files)
    gateway.tickets.note(ticketId, { actor: 'kernel', text: sentNote(names, files) })
  }
  // A delivered Ticket's own files go out with its result (a server install has no other way to hand them over).
  const filesOf = (ticketId: string): ResultFiles => {
    const view = gateway.tickets.view(ticketId)
    const files = resultFiles({
      ticketId, title: view.title, attached: view.workspace.attached, local: sites.isLocal(sites.execSite(ticketId)),
      workDir: join(handsPaths(paths.handsRoot).ticketsDir, ticketId, 'work'), outDir: join(paths.osHome, 'results'), skip: unchangedSent(sentDir, ticketId),
    })
    if (files.error !== undefined) ledger.append({ kind: 'ticket.files-failed', actor: 'kernel', subject: ticketId, data: { error: files.error } })
    return files
  }
  const checks = new Checks({
    db, ledger, policy, campaign, tickets: gateway.tickets, bearers, outbox: gateway.outbox, now,
    resultFiles: filesOf,
    paused: () => gateway.paused, alert: (key, text) => gateway.alert(key, text), ownerThread: () => gateway.ownerHomeThread(),
  })
  const runs = new Runs({ campaign, ledger })
  // One brain, many machines: a hub only when install.yaml names a listener.
  const install = loadInstall(paths.installYaml)
  const fixedPorts = install.role === 'brain' ? install.brain.ports : undefined
  const batonServer = await listenRemembered(db, 'baton_port', fixedPorts?.baton, port => startBatonServer(baton, bearers, checks, runs, port))
  const watchBearers = new WatchBearers(now)
  const proxy = await listenRemembered(db, 'proxy_port', fixedPorts?.proxy, port => new EgressProxy(db, bearers, gateway.tickets, now, watchBearers).start(port))
  // The hands boot audit, and on Linux the hands world's egress tripwire after each run.
  const bootAudit = options.bootAudit
    ? new BootAuditCheck(runAuditCli(process.execPath, options.bootAudit.cli), now, {
      afterRun: (answer) => {
        if (answer.installed === true && process.platform === 'linux') requestTripwire(db, sites.machine().siteId, Number(new URL(proxy.url).port), now())
        if (answer.installed !== false && answer.designed !== false && answer.ok !== true) {
          const failures = answer.failures ?? ['the audit failed']
          gateway.alert(`boot-audit:${createHash('sha256').update(failures.join('\n')).digest('hex').slice(0, 12)}`, auditAlert(failures, policy.current().policy.gateway.wordCaps.alert))
        }
      },
      tripwire: () => {
        const answer = latestTripwire(db)
        return answer === null ? [] : tripwireFailures(answer)
      },
    })
    : null
  const requireAudit = () => policy.current().policy.hands.requireAudit ?? process.platform === 'linux'
  let brokerUrl: string | null = null
  const pairings = new Pairings({ db, ledger, sites, now, limits: () => ({ minutes: policy.current().policy.link.pairMinutes, attempts: policy.current().policy.link.pairAttempts }) })
  const loopback = (url: string | null) => {
    if (url === null) return null
    const u = new URL(url)
    return { host: u.hostname, port: Number(u.port) }
  }
  const hub = install.role === 'brain' && install.brain.link !== undefined
    ? new LinkHub({
      db, ledger, sites, pairings, now, policy: () => policy.current().policy.link, deployment: () => deployment(db),
      newerBrain: (epoch, site) => retire(epoch, site),
      tell: (text, key, threadId) => {
        if (threadId !== null) gateway.enqueueFromHost({ threadId, purpose: 'result', text, idempotencyKey: key })
        else void gateway.tellOwner({ purpose: 'alert', severity: 'next', text, idempotencyKey: key })
      },
      target: name => loopback(name === 'baton' ? batonServer.url : name === 'proxy' ? proxy.url : brokerUrl),
    })
    : null
  const linkPort = hub === null || install.role !== 'brain' ? null : (await hub.listen(install.brain.link!)).port
  const machines = new Machines({ db, sites, hub, pairings, deployment: () => deployment(db), now, address: install.role === 'brain' ? install.brain.address ?? null : null })
  /** "laptop offline since 23:10" for an unlinked remote machine, else null. */
  const awayText = (machine: SiteRow): string | null => {
    if (sites.isLocal(machine) || hub?.linked(machine.siteId) === true) return null
    return `${machine.name} ${offlineText(hub?.offlineOf(machine.siteId) ?? null, now())}`
  }
  /** `laptop:daemon` → the repo site of a folder that machine offers; null when not that form. */
  const offeredFolder = (ref: string): SiteRow | { refused: string } | null => {
    const m = /^([a-z0-9][a-z0-9-]{0,39}):([a-z0-9][a-z0-9-]{0,39})$/.exec(ref)
    if (!m) return null
    const machine = sites.byName(m[1]!)
    if (machine === null || machine.kind !== 'machine' || sites.isLocal(machine)) return { refused: `no remote machine ${m[1]}; /sites lists them` }
    const offer = hub?.helloOf(machine.siteId)?.folders.find(f => f.name === m[2]) ?? null
    if (offer !== null) return sites.forRemoteFolder(machine, offer)
    // Away: a folder adopted earlier still names its site.
    const known = sites.byName(m[2]!)
    if (known !== null && known.kind === 'repo' && known.machineId === machine.siteId) return known
    return { refused: `${m[1]} does not offer a folder named ${m[2]}${hub?.linked(machine.siteId) ? '' : ' (or it is offline)'}; offer it there with daemon site offer` }
  }
  gateway.tickets.machines = {
    remoteFolder: (ref) => {
      const site = offeredFolder(ref)
      return site === null || 'refused' in site ? site : { path: site.path!, access: site.access ?? 'read' }
    },
    offline: ticketId => awayText(sites.execSite(ticketId)) !== null,
    auditBlocked: ticketId => bootAudit !== null && sites.isLocal(sites.execSite(ticketId)) && bootAudit.blocks(requireAudit()),
    ackSentence: (request) => {
      const machine = request.machine === undefined ? null : sites.byName(request.machine)
      if (machine === null || machine.kind !== 'machine' || awayText(machine) === null) return null
      const off = hub?.offlineOf(machine.siteId) ?? null
      if (off?.reason === 'sleeping') return `Your ${machine.name} is asleep; this starts when it wakes.`
      if (off === null || off.reason === 'never') return `Your ${machine.name} has not connected yet; this starts when it does.`
      return `Your ${machine.name} has been ${offlineText(off, now())}; this starts when it reconnects.`
    },
  }
  /** A newer brain exists: seal this state, tell the owner once, stop acting. */
  const retire = (epoch: number, site: string): void => {
    seal(db, ledger, now(), epoch, `site ${site} presented epoch ${epoch}`)
    gateway.alert(`brain-sealed:${epoch}`, `Site ${site} has seen a newer brain (epoch ${epoch}). This install sealed its state and stops acting; the brain is elsewhere now.`)
    gateway.pause('kernel')
    options.onSealed?.()
  }
  const standing = new StandingAnswers({ db, ledger, policy, now })
  const gate = new HumanGate({
    db, ledger, tickets: gateway.tickets, questions: gateway.questions, outbox: gateway.outbox, paused: () => gateway.paused,
    standing, siteOf: ticketId => sites.ofTicket(ticketId)?.name ?? null,
  })
  gateway.questions.onAnswered(questionId => gate.answered(questionId))
  const legs = new LegOutcomes({
    db, ledger, policy, tickets: gateway.tickets, baton, bearers, outbox: gateway.outbox, campaign, checks, gate,
    resultFiles: filesOf,
    paused: () => gateway.paused, alert: (key, text) => gateway.alert(key, text),
  })
  const routines = new Routines({
    db, ledger, policy, tickets: gateway.tickets, outbox: gateway.outbox, dir: join(paths.osHome, 'routines'),
    paused: () => gateway.paused, alert: (key, text) => gateway.alert(key, text), ownerThread: () => gateway.ownerHomeThread(),
    attached: (ticketId) => { sites.attachTicket(ticketId) },
  })
  const digests = new Digests({
    db, ledger, policy, outbox: gateway.outbox, paused: () => gateway.paused, homeThread: personId => gateway.homeThread(personId),
    ownerLine: slot => gateway.evals.digestLine(slot),
  })
  const deskRouter = new DeskRouter(db, now)
  const briefs = new Briefs({ db, sites, rules: houseRules, policy: () => policy.current().policy, now })

  // A failing tick listener is recorded at most once an hour per distinct error, not once a second.
  const clockFailures = new Map<string, number>()
  const clock = new Clock(options.tickMs ?? 1000, now, (error) => {
    const text = String(error).slice(0, 400)
    const at = now().getTime()
    if (at - (clockFailures.get(text) ?? Number.NEGATIVE_INFINITY) < 3_600_000) return
    clockFailures.set(text, at)
    ledger.append({ kind: 'clock.failed', actor: 'clock', data: { error: text } })
  })
  clock.onTick(() => gateway.tick())
  clock.onTick(() => gateway.questions.expireDue())
  clock.onTick(() => memory.captureDelivered())
  clock.onTick(at => applyPolicyInbox(paths.osHome, policy, ledger, at))
  const rulesFile = new RulesFile({ path: join(paths.osHome, 'policy', 'rules.yaml'), db, policy, ledger })
  clock.onTick(() => rulesFile.tick())
  clock.onTick(at => routines.tick(at))
  clock.onTick(() => capture.tick())
  clock.onTick(at => consolidate.tick(at))
  clock.onTick(at => recordGate(db, policy.current().policy, at, entry => ledger.append(entry)))
  clock.onTick(at => digests.tick(at))
  clock.onTick(at => sites.tick(at))
  // Sent and received files are kept 30 days; checked once an hour.
  let prunedAt = 0
  clock.onTick((at) => {
    if (at.getTime() - prunedAt < 3_600_000) return
    prunedAt = at.getTime()
    const removed = pruneOlder(paths.receivedDir, RECEIVED_DAYS, at) + pruneOlder(sentDir, RECEIVED_DAYS, at)
    if (removed > 0) ledger.append({ kind: 'files.pruned', actor: 'clock', data: { removed, days: RECEIVED_DAYS } })
  })
  const githubToken = (): string | undefined => {
    const config = loadGatewayConfig(paths)
    return config.github.enabled ? readCredential(config.credentialsFile, config.github.tokenRef) : undefined
  }
  const proposals = new FileProposals({
    db, ledger, osHome: paths.osHome, now, minEvery: () => policy.current().policy.watches.minEveryMinutes,
    send: (draft, attachments) => gateway.enqueueWithFiles(draft, attachments),
  })
  const adoption = new Adoption({
    db, ledger, policy, sites, standing, proposals, send: draft => gateway.enqueueFromHost(draft),
    forbidden: [paths.dshHome, paths.handsRoot, join(homedir(), '.dsh')],
    githubConnected: () => githubToken() !== undefined,
  })
  const bootedAt = now()
  const watches = new Watches({
    db, ledger, policy, sites, dir: join(paths.osHome, 'watches'), osHome: paths.osHome, now, paused: () => gateway.paused,
    tell: (text, severity, key) => void gateway.tellOwner({ purpose: 'alert', severity, text: fit(text, policy.current().policy.gateway.wordCaps.alert), idempotencyKey: key }),
    alert: (key, text) => gateway.alert(key, text),
    then: input => openThenTicket({ db, tickets: gateway.tickets, policy, sites, ownerThread: () => gateway.ownerHomeThread() }, input),
    selfCheck: what => measureSelf(what, {
      db, osHome: paths.osHome, dbPath: paths.dbPath, now, minGb: () => policy.current().policy.watches.selfMinGb,
      clockLive: () => clock.isLive(), adapters: () => gateway.adapterStatus(), startedAt: bootedAt,
      supervisorDir: paths.supervisorDir, hostRestartsPerDay: () => policy.current().policy.watches.hostRestartsPerDay,
      quota: { learner: options.quotaLearner !== undefined, windowDays: () => policy.current().policy.quota.conservativeWindowDays },
      ...bootAudit === null ? {} : { bootAudit: () => bootAudit.measure() },
    }),
    githubToken,
    offline: site => awayText(sites.machineOf(site)),
  })
  const backups = new Backups({ db, ledger, policy, paths, now })
  const selfWork = new SelfWork({ db, ledger, policy, sites, tickets: gateway.tickets, now, send: draft => gateway.enqueueFromHost(draft), ownerThread: () => gateway.ownerHomeThread() })
  const learningAsk = new LearningModeAsk({
    db, ledger, policy, now, send: draft => gateway.enqueueFromHost(draft), ownerThread: () => gateway.ownerHomeThread(),
    apply: input => gateway.policyChanges.apply(input),
  })
  const scorecard = new Scorecard({
    db, ledger, now, selfWork: () => selfWork.site() !== null,
    digest: (text, key, buttons) => void gateway.tellOwner({ purpose: 'digest', severity: 'digest', text, idempotencyKey: key, ...buttons.length > 0 ? { buttons: [...buttons] } : {} }),
  })
  // The backup job before the watches, so a wake past `backup.at` backs up before the freshness check.
  clock.onTick(() => backups.tick())
  clock.onTick(at => watches.tick(at))
  let probationAt = 0
  clock.onTick((at) => {
    if (at.getTime() - probationAt < 60_000) return
    probationAt = at.getTime()
    houseRules.tick()
    cards.tick()
    scorecard.tick(policy.current().policy.report.weekly)
    selfWork.tick()
    learningAsk.tick()
    machines.tick(at, policy.current().policy.link.tellAfterHours, (siteId, name) => ({
      tickets: waitingTickets(siteId),
      watches: watches.waitingOn(name),
    }), (text, key) => ownerDigest(text, key))
  })
  /** Tickets of a machine that are parked only because it is away. */
  const waitingTickets = (siteId: string): number => db.prepare('SELECT ticket_id FROM tickets WHERE exec_site_id = ?').all(siteId)
    .filter(r => gateway.tickets.stage(String(r.ticket_id)).reason === 'site-offline').length
  const learner = options.quotaLearner ? new QuotaLearner({ db, ledger, policy, codexHome: options.quotaLearner.codexHome }) : null
  if (learner) clock.onTick(at => learner.tick(at))
  // A brain with no Codex CLI logs learns from the broker's readings.
  const brokerScales = new BrokerScales({ db, ledger, prices: () => policy.current().policy.models })
  clock.onTick(at => brokerScales.tick(at))
  // Last: the gateway re-gates kept Triggers at start, and their handlers (presses, /adopt) use
  // everything built above.
  gateway.start()
  clock.start()

  const panelView = () => panelState({
    db, policy, tickets: gateway.tickets, budget, now, paused: () => gateway.paused, clockLive: () => clock.isLive(), adapters: () => gateway.adapterStatus(),
    routineProblems: () => routines.problems(),
    watchProblems: () => watches.problems(),
    importNote: () => {
      if (!gateway.paused) return null
      const report = db.prepare("SELECT value FROM kernel_state WHERE key = 'import_report'").get()?.value
      return report === undefined ? null : String(report)
    },
    machinesAway: () => db.prepare("SELECT site_id FROM sites WHERE kind = 'machine' AND retired_at IS NULL").all().flatMap((r) => {
      const machine = sites.byId(String(r.site_id))!
      const away = awayText(machine)
      const tickets = away === null ? 0 : waitingTickets(machine.siteId)
      return tickets === 0 ? [] : [{ away: away!, tickets }]
    }),
    driftAlarms: () => {
      const row = db.prepare("SELECT value FROM kernel_state WHERE key = 'drift_alarms'").get()
      return row ? (JSON.parse(String(row.value)) as Array<{ text: string }>).map(a => `Learning drift: ${a.text}`) : []
    },
    review: () => ({ rules: gateway.evals.tally(), wouldAccept: gateway.evals.wouldAccepts(new Date(now().getTime() - 7 * 86_400_000), 20) }),
    memoryPaused: () => {
      const owner = db.prepare("SELECT 1 FROM persons WHERE class = 'owner'").get() ? gateway.identity.ownerPerson() : null
      const level1 = owner === null ? null : memoryL1.status(owner)
      return level1 !== null && level1.enabled && level1.paused
    },
  })
  /** Where a machine's hands are: this install's, or a linked site's forwarders. */
  const where = (machine: SiteRow) => {
    const local = sites.isLocal(machine)
    const hello = local ? null : hub?.helloOf(machine.siteId) ?? null
    return {
      site: machine.name, platform: machine.platform ?? process.platform, local, linked: local || hello !== null,
      remote: hello === null ? null : { handsRoot: hello.handsRoot, forwarders: hello.forwarders },
    }
  }
  const startedAt = now().toISOString()
  const handlers: Handlers = {
    'health': () => {
      const storageWritable = canWrite(db)
      const lastTick = clock.lastTickAt
      return {
        ok: storageWritable && clock.isLive(),
        pid: process.pid,
        startedAt,
        schemaVersion,
        storageWritable,
        clockLastTickAt: lastTick ? lastTick.toISOString() : null,
      }
    },
    'panel.state': () => panelView(),
    'console.board': () => consoleBoard({
      db, tickets: gateway.tickets, panel: panelView, routineProblems: () => routines.problems(), scorecard: () => scorecard.render(), now,
    }),
    'console.learning': () => consoleLearning({ db, policy: () => policy.current().policy, now }),
    // A root that is not on this machine (a laptop path after the move) opens nothing here, so it is not listed.
    'console.machines': () => ({ at: now().toISOString(), machines: machines.view(), roots: policy.current().policy.tickets.attachRoots.filter(r => existsSync(r)), keptDays: RECEIVED_DAYS }),
    'console.runs': () => consoleRuns({
      db, tickets: gateway.tickets, now, ticketsDir: handsPaths(paths.handsRoot).ticketsDir,
      siteOf: (ticketId) => {
        const site = sites.execSite(ticketId)
        return { name: site.name, local: sites.isLocal(site) }
      },
    }),
    'identity.claimOwner': ({ accountId, actor }) => ({ text: gateway.identity.claimOwner(accountId, actor, paths.ownerFile) }),
    'tickets.files': ({ ticketId }) => {
      const view = gateway.tickets.view(ticketId)
      const site = sites.execSite(ticketId)
      const local = sites.isLocal(site)
      return { title: view.title, site: site.name, local, path: local ? join(handsPaths(paths.handsRoot).ticketsDir, ticketId, 'work') : null }
    },
    'console.switch': ({ kind, id, on }) => ({ text: kind === 'routine' ? routines.switch(id, on, now()) : watches.switch(id, on) }),
    'panel.trace': ({ query }) => panelTrace(db, query),
    'panel.pause': ({ paused }) => {
      if (paused && !gateway.paused) gateway.pause('owner:panel')
      if (!paused && gateway.paused) gateway.resume('owner:panel')
      return { paused: gateway.paused }
    },
    'ledger.append': params => ledger.append(params),
    'policy.current': () => policy.current(),
    'policy.propose': ({ policy: doc, author, reason }) => ({ revision: policy.propose(doc, author, reason) }),
    'policy.view': ({ path }) => {
      const current = policy.current()
      const value = path ? policyAt(current.policy, path) : current.policy
      if (value === undefined) throw new Error(`no setting ${path}`)
      return { revision: current.revision, path: path ?? '', value }
    },
    'policy.changePropose': input => gateway.proposePolicyChange(input),
    'policy.changeApply': input => gateway.policyChanges.apply(input),
    'gateway.platforms': () => gateway.platforms.view(),
    'gateway.platformApply': async ({ change, actor }) => ({ text: await gateway.platforms.apply(change, actor) }),
    'gateway.platformPropose': input => gateway.proposePlatformChange(input),
    'sites.view': () => ({ text: [adoption.list(), machines.list()].filter(t => t !== '').join('\n') }),
    'sites.pair': ({ name }) => {
      const made = machines.pair(name, null)
      return 'refused' in made ? made : { ...made, install: INSTALL_HANDS }
    },
    'self.status': ({ personId }) => ({
      lines: selfStatus({
        db, now, policy: () => policy.current(), memory: id => memory.status(id), level1: id => memoryL1.status(id), evolveStopped: () => evolve.stopped(),
      }, personId),
    }),
    'quota.recordScales': ({ scales }) => ({ stored: recordQuotaScales(db, ledger, scales, now()) }),
    'host.heartbeat': () => {
      gateway.hostLink.heartbeat()
      return { ok: true }
    },
    'triggers.claim': ({ max }) => ({ triggers: gateway.hostLink.claim(max, policy.current().policy.gateway.host.claimLeaseSeconds) }),
    'triggers.delivered': ({ triggerId }) => {
      gateway.hostLink.delivered(triggerId)
      return { ok: true }
    },
    'gateway.enqueue': draft => gateway.enqueueFromHost(draft),
    'desk.route': ({ triggerId }) => deskRouter.route(triggerId, policy.current().policy.gateway.desk),
    'book.note': ({ triggerId, entryId, text }) => {
      book.note(entryId, gateway.identity.personOfTrigger(triggerId), 'desk', text)
      return { ok: true }
    },
    'book.close': ({ triggerId, entryId, note }) => {
      book.close(entryId, gateway.identity.personOfTrigger(triggerId), 'desk', note)
      return { ok: true }
    },
    'memory.remember': ({ triggerId, text }) => {
      const envelopeId = gateway.hostLink.envelopeOf(triggerId)
      return { factId: memory.remember(gateway.identity.personOfTrigger(triggerId), text, { envelopeId, viaDesk: true }) }
    },
    'memory.captureApp': ({ sessionId, seq, role, text }) => {
      const owner = db.prepare("SELECT 1 FROM persons WHERE class = 'owner'").get() ? gateway.identity.ownerPerson() : null
      return { captured: owner !== null && memory.captureApp(owner, { sessionId, seq, role, text }), personId: owner }
    },
    'memory.deriveBatch': ({ personId, max }) => memoryL1.deriveBatch(personId, max, policy.current().policy.memory.level1.maxBadBatches),
    'memory.applyDerived': ({ personId, upTo, batch }) => memoryL1.applyDerived(personId, upTo, batch, policy.current().policy.memory.level1.maxBadBatches),
    'memory.dreamInput': ({ personId }) => dream.input(personId),
    'memory.applyDream': ({ personId, batch }) => dream.apply(personId, batch),
    'memory.fallback': ({ personId, kind, reason }) => {
      memoryL1.recordFallback(personId, kind, reason)
      return { ok: true }
    },
    'edits.propose': proposal => gateway.proposeEdit(proposal),
    'budget.record': ({ limits, ...report }) => {
      if (limits !== undefined) recordReading(db, { requestId: report.requestId, model: report.model, input: report.input, cached: report.cached, output: report.output, limits }, now())
      return budget.record(report)
    },
    'broker.upstream': ({ status }) => {
      db.prepare("INSERT INTO kernel_state (key, value) VALUES ('grant', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ status, at: now().toISOString() }))
      return { ok: true as const }
    },
    'budget.admit': request => budget.admit(request),
    'budget.status': () => ({ today: budget.daySpent(), scale: budget.admissionScale(), dailyCapPct: policy.current().policy.caps.dailyGlobalPct }),
    'hands.endpoints': () => ({ batonUrl: batonServer.url, proxyUrl: proxy.url }),
    'link.broker': ({ url }) => {
      brokerUrl = url
      return { ok: true as const }
    },
    'hands.mint': ({ ticketId, leg }) => ({ bearer: bearers.mint(ticketId, leg) }),
    'hands.revoke': ({ ticketId, leg }) => ({ revoked: bearers.revoke(ticketId, leg) }),
    'relay.runnable': ({ max }) => ({ tickets: legs.runnable(max).map(t => ({ ...t, local: sites.isLocal(sites.execSite(t.ticketId)) })), paused: gateway.paused }),
    'relay.openLegs': () => ({ legs: legs.openLegs() }),
    'legs.start': ({ ticketId, sessionId }) => gateway.tickets.startLeg(ticketId, sessionId),
    'legs.end': input => legs.end(input),
    'campaign.view': ({ ticketId }) => baton.campaignRitual(ticketId),
    // A check whose Ticket's machine is away waits with it.
    'checks.pending': () => ({ checks: checks.pending().filter(c => !gateway.tickets.machines?.offline(c.ticketId)).map(c => ({ ...c, local: sites.isLocal(sites.execSite(c.ticketId)) })) }),
    'probes.claim': ({ max }) => ({ probes: sites.claimProbes(max) }),
    'probes.complete': ({ jobId, ...result }) => {
      if ('egress' in result) completeTripwire(db, jobId, result.egress, now())
      else sites.completeProbe(jobId, result)
      return { ok: true as const }
    },
    'brief.for': ({ ticketId, session, role }) => briefs.for(ticketId, session, role),
    'sites.execFor': ({ ticketId }) => where(sites.execSite(ticketId)),
    'sites.machine': ({ name }) => {
      const site = sites.byName(name)
      if (site === null || site.kind !== 'machine') throw new Error(`no machine ${name}`)
      return where(site)
    },
    'sites.observe': ({ legId, dshSessionId, observation }) => sites.observe(legId, dshSessionId, observation),
    'rules.propose': input => proposeRule(db, cards, input),
    'score.render': () => ({ text: scorecard.render() }),
    'files.propose': input => proposals.propose(input),
    'files.ownerApply': input => proposals.applyOwner(input),
    'sites.adopt': ({ triggerId, folder, name }) => {
      const trigger = db.prepare('SELECT thread_id, sender_class FROM triggers WHERE trigger_id = ?').get(triggerId)
      if (!trigger || trigger.sender_class !== 'owner') throw new Error('only the owner can adopt folders')
      const site = adoption.adopt({ folder, ...name === undefined ? {} : { name }, threadId: String(trigger.thread_id), key: `result:${triggerId}` })
      return { site: site.name }
    },
    'watches.claim': ({ max }) => ({ jobs: watches.claimJobs(max, watchBearers) }),
    'watches.complete': ({ jobId, ...run }) => {
      watches.completeJob(jobId, run)
      return { ok: true as const }
    },
    'rules.deskShown': ({ sessionId, ruleIds }) => {
      db.prepare('INSERT INTO desk_briefs (session_id, rule_ids, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(sessionId, JSON.stringify(ruleIds), now().toISOString())
      return { ok: true as const }
    },
    'runs.claim': ({ max }) => ({ runs: runs.claim(max) }),
    'runs.complete': ({ runId, ...result }) => ({ answered: runs.complete(runId, result) }),
    'checks.start': ({ checkId }) => checks.start(checkId),
    'checks.verdict': ({ checkId }) => ({ verdict: checks.verdict(checkId) }),
    'checks.complete': ({ checkId, ...report }) => {
      const { result } = checks.complete(checkId, report)
      if (result === 'pass') sites.verified(checks.ticketOf(checkId), report.code)
      return { result, stage: gateway.tickets.stage(checks.ticketOf(checkId)).stage }
    },
    'tickets.get': ({ ticketId }) => ({ ticket: gateway.tickets.view(ticketId), inbox: gateway.tickets.unseen(ticketId) }),
    'tickets.create': request => transaction(db, () => {
      const sent = request.files === undefined ? null : checkSent(request.files, sentStores, policy.current().policy.tickets.attachMaxMb)
      const { ticketId, entryId } = gateway.tickets.createFromTrigger(request)
      const folderSite = sites.attachTicket(ticketId)
      // A folder another machine offered read-only has one way to work: on a copy there.
      if (folderSite !== null && !sites.isLocal(folderSite) && folderSite.access !== 'write') gateway.tickets.setFolderMode(ticketId, 'copy', 'site-offer')
      if (request.machine !== undefined) sites.runOn(ticketId, request.machine)
      if (sent !== null) handOverSent(ticketId, sent)
      gate.askFolder(ticketId, policy.current().policy)
      return { ticketId, entryId }
    }),
    'tickets.createFromApp': request => transaction(db, () => {
      const threadId = gateway.ownerHomeThread()
      if (threadId === null) throw new TicketRefused('no-trigger', 'daemon has no chat with you yet to send the result to: message it once on a chat platform (or the local inbox) first')
      const sent = request.files === undefined ? null : checkSent(request.files, sentStores, policy.current().policy.tickets.attachMaxMb)
      const ticketId = gateway.tickets.createForOwner({
        requestId: request.requestId, threadId, class: request.class, title: request.title, scope: request.scope, criteria: request.criteria,
        ...request.minutes === undefined ? {} : { minutes: request.minutes },
        ...request.folder === undefined ? {} : { folder: request.folder },
        ...request.folderMode === undefined ? {} : { folderMode: request.folderMode },
      })
      const folderSite = sites.attachTicket(ticketId)
      if (folderSite !== null && !sites.isLocal(folderSite) && folderSite.access !== 'write') gateway.tickets.setFolderMode(ticketId, 'copy', 'site-offer')
      if (request.machine !== undefined) sites.runOn(ticketId, request.machine)
      if (sent !== null) handOverSent(ticketId, sent)
      gate.askFolder(ticketId, policy.current().policy)
      return { ticketId, machine: sites.execSite(ticketId).name, delivery: threadId }
    }),
    'tickets.placeSent': ({ ticketId }) => {
      const placed = placeSent(sentDir, ticketId, join(handsPaths(paths.handsRoot).ticketsDir, ticketId, 'work'))
      if (placed > 0) ledger.append({ kind: 'ticket.files-placed', actor: 'relay', subject: ticketId, data: { files: placed } })
      return { placed }
    },
    'tickets.status': ({ triggerId, ticketId }) => {
      const personId = gateway.identity.personOfTrigger(triggerId)
      if (ticketId === undefined) return { tickets: gateway.tickets.list({ personId, live: true, limit: 10 }) }
      gateway.tickets.assertAccess(ticketId, personId)
      return { tickets: [gateway.tickets.view(ticketId)] }
    },
    'tickets.message': ({ triggerId, ticketId, text }) => {
      const personId = gateway.identity.personOfTrigger(triggerId)
      gateway.tickets.assertAccess(ticketId, personId)
      return { noteId: gateway.tickets.note(ticketId, { actor: `desk:${personId}`, text, sourceTriggerId: triggerId, fromPersonId: personId }) }
    },
    'tickets.stop': ({ triggerId, ticketId, reason }) => {
      const personId = gateway.identity.personOfTrigger(triggerId)
      gateway.tickets.assertAccess(ticketId, personId)
      gateway.tickets.stop(ticketId, `person:${personId}`, reason)
      return { ok: true }
    },
    'web.post': (input) => {
      const web = gateway.adapter('web') as { post?: (i: typeof input) => void } | undefined
      if (!web?.post) throw new Error('web chat is off (gateway.yaml web.enabled)')
      web.post(input)
      return { ok: true }
    },
    'web.history': ({ limit }) => ({ messages: webHistory(db, limit) }),
    'learner.episode': episode => learnStore.episode(episode),
    'learner.stage': ({ episodeId, candidates }) => ({ results: learnStore.stage(episodeId, candidates as CandidateDraft[]) }),
    'learner.captureClaim': ({ max }) => ({ items: capture.claim(max) }),
    'learner.captureDone': ({ itemId, result, detail }) => {
      capture.done(itemId, result, detail)
      return { ok: true }
    },
    'learner.replaySources': ({ max }) => ({ sources: replays.sources(max) }),
    'learner.replayAdd': input => ({ replayId: replays.add(input) }),
    'learner.runStart': input => ({ runId: replays.runStart(input) }),
    'learner.runEnd': (input) => {
      replays.runEnd({ ...input, report: input.report ?? null })
      return { ok: true }
    },
    'learner.consolidateClaim': () => ({ work: consolidate.claim() }),
    'learner.judge': ({ runId, candidateId }) => consolidate.judgeCandidate(runId, candidateId),
    'learner.consolidateDone': ({ runId, replays: count, stoppedBy }) => ({ line: consolidate.done(runId, { replays: count, stoppedBy }) }),
    'learner.skillLoads': ({ sessionId, ticketId, skills }) => ({ recorded: learnStore.recordLoads(sessionId, ticketId ?? null, skills) }),
    'evolve.claim': () => ({ work: evolve.claim() }),
    'evolve.propose': input => evolve.propose(input),
    'evolve.run': (input) => {
      evolve.run({ ...input, report: input.report ?? null })
      return { ok: true }
    },
    'evolve.judge': ({ roundId, variantId }) => evolve.judge(roundId, variantId),
    'evolve.observe': ({ rolloutId, passed, total }) => evolve.observe(rolloutId, passed, total),
    'evolve.harness': input => evolve.harness(input),
    'evolve.done': ({ roundId, stoppedBy }) => ({ line: evolve.done(roundId, stoppedBy) }),
    'router.claim': ({ max }) => ({ cards: gateway.evals.claim(max) }),
    'router.decide': ({ decisions }) => ({ results: gateway.evals.decide(decisions) }),
    'router.lookup': ({ threadId }) => ({ tickets: gateway.tickets.onThread(threadId, 10) }),
    'router.stop': ({ ticketId, reason }) => {
      gateway.tickets.stopForRouter(ticketId, reason)
      return { ok: true }
    },
    'questions.ask': ask => gateway.askQuestion(ask),
    'questions.status': ({ questionId }) => gateway.questions.status(questionId),
    'questions.cancel': ({ questionId }) => {
      gateway.questions.cancel(questionId)
      return { ok: true }
    },
    'desk.rotate': ({ triggerId }) => {
      deskRouter.requestRotation(triggerId)
      return { ok: true }
    },
  }

  const key = newKey()
  writeFileSync(paths.rpcKeyFile, key)
  endpoint.serve(key, handlers)
  let sitesServer: Server | null = null
  if (hub !== null) {
    sitesServer = await listenSitesPipe(paths.sitesPipeName, () => key, (name, target) => {
      const site = sites.byName(name)
      if (site === null || site.kind !== 'machine' || sites.isLocal(site)) return { refused: `no remote machine ${name}` }
      return (target === 'chrome' ? hub.openChrome(site.siteId) : hub.openHands(site.siteId)) ?? { refused: `${name} is not linked` }
    })
  }
  ledger.append({ kind: 'kernel.boot', actor: 'kernel', data: { pid: process.pid, schemaVersion } })

  return {
    paths,
    gateway,
    memory,
    budget,
    baton,
    clock,
    link: hub === null ? null : { hub, port: linkPort! },
    async stop() {
      gateway.stop()
      clock.stop()
      sitesServer?.close()
      await hub?.stop()
      await learner?.settle()
      batonServer.server.close()
      proxy.server.close()
      proxy.server.closeAllConnections()
      await endpoint.close()
      ledger.append({ kind: 'kernel.stop', actor: 'kernel', data: { pid: process.pid } })
      db.close()
      rmSync(paths.rpcKeyFile, { force: true })
    },
  }
}

/**
 * `kernel --seal`: run once by the supervisor when this install joins a brain
 * elsewhere, so the kernel stays the only writer of `os.db`. Seals an unsealed state and exits.
 */
export function sealForJoin(paths: DaemonPaths, reason: string, now: () => Date = () => new Date()): 'sealed' | 'already' | 'none' {
  if (!existsSync(paths.dbPath)) return 'none'
  const db = openWriter(paths.dbPath)
  try {
    if (sealOf(db) !== null) return 'already'
    migrate(db, loadMigrations(), now)
    const ledger = new Ledger(db, now)
    const current = ensureDeployment(db, ledger, now())
    seal(db, ledger, now(), current.epoch + 1, reason)
    return 'sealed'
  } finally {
    db.close()
  }
}

/** The panel chat's Thread, oldest first: the owner's messages and daemon's, with each message's state. */
function webHistory(db: DatabaseSync, limit: number) {
  return db.prepare(`
    SELECT * FROM (
      SELECT envelope_id AS id, 'owner' AS who, text, received_at AS at, 'stored' AS state, NULL AS buttons FROM envelopes WHERE thread_id = 'web:owner' AND command_name IS NOT 'button'
      UNION ALL
      SELECT item_id AS id, 'daemon' AS who, text, created_at AS at, state, buttons FROM outbox_items WHERE thread_id = 'web:owner'
    ) ORDER BY at DESC LIMIT ?
  `).all(limit).reverse().map(r => ({
    id: String(r.id), from: r.who === 'owner' ? 'owner' as const : 'daemon' as const, text: String(r.text), at: String(r.at), state: String(r.state),
    buttons: r.buttons === null ? [] : JSON.parse(String(r.buttons)) as Array<{ id: string, label: string }>,
  }))
}

/** A write lock can be taken and released: the disk and the file accept writes. */
function canWrite(db: DatabaseSync): boolean {
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK;')
    return true
  } catch {
    return false
  }
}

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type MachineReading, summary } from '@daemon/resources'
import type { Browser, BrowserContext } from 'playwright-core'
import type { Audit } from './audit.ts'
import { PlaywrightBridge } from './bridge.ts'
import { LEAN_ARGS, type LaunchPlan } from './chromium.ts'
import type { Desk } from './desk.ts'
import type { BrowserPaths } from './paths.ts'
import { type FilterProxy, startProxy } from './proxy.ts'
import type { Reach } from './reach.ts'
import type { BrowserSettings } from './settings.ts'
import { LiveView } from './view.ts'

/**
 * Every open browser session. Throwaway sessions share one Chromium, each in its own isolated context;
 * a logged-in profile has a Chromium of its own, because its data folder belongs to one process.
 * Chromium starts on the first session and stops with the last.
 */

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
export const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/
/** The in-app browser: a logged-in profile of its own, shown on the desk display. */
export const DESK_PROFILE = 'desk'

/** What one more session is assumed to cost. */
const SESSION_COST_MB = 350
/** A session unused this long may be closed early to make room for a new one. */
const EVICT_AFTER_MS = 2 * 60_000
const VIEWPORT = { width: 1280, height: 800 }
const NAVIGATION_TIMEOUT_MS = 30_000

/** A refusal worded for the agent or the owner. Anything else is a fault. */
export class BrowserRefused extends Error {}

export interface Caller {
  readonly kind: 'owner' | 'worker'
  /** Sessions are named within a scope: all of the owner's agents share one, each Ticket has its own. */
  readonly scope: string
  readonly uploadRoots: readonly string[]
}

export interface Session {
  readonly id: string
  readonly scope: string
  readonly name: string
  readonly profile: string | null
  readonly openedAt: number
  readonly context: BrowserContext
  readonly bridge: PlaywrightBridge
  readonly view: LiveView
  lastUsed: number
  /** The app chat that last worked in this session, so its side panel can show it; null for workers. */
  chat: string | null
  /** When an agent last ran a tool here (0 before any): the side panel opens on agent work, not on the owner's own. */
  agentAt: number
  /** While the owner holds the wheel, agents' tool calls are refused. */
  wheel: 'agent' | 'owner'
  queue: Promise<unknown>
}

export interface OpenRequest {
  readonly caller: Caller
  readonly name: string
  readonly profile?: string
  readonly url?: string
  readonly wheel?: 'agent' | 'owner'
  readonly chat?: string
  /** Show it on the desk (the in-app browser): the owner's only, always the `desk` profile. */
  readonly visible?: boolean
}

export interface LoginRequest {
  readonly profile: string
  readonly url: string
  readonly reason: string
  readonly at: string
  status: 'waiting' | 'in-progress' | 'done' | 'declined'
}

export interface ProfileInfo {
  readonly name: string
  readonly loggedInAt: string | null
  readonly site: string | null
  readonly open: boolean
}

export interface SessionsDeps {
  readonly paths: BrowserPaths
  readonly settings: BrowserSettings
  readonly plan: () => Promise<LaunchPlan>
  readonly read: () => Promise<MachineReading>
  readonly audit: Audit
  readonly blockedPorts: () => readonly number[]
  /** The in-app browser's display, where the machine has one. */
  readonly desk?: Desk
}

export class Sessions {
  private readonly deps: SessionsDeps
  private readonly byKey = new Map<string, Session>()
  private readonly opening = new Map<string, Promise<Session>>()
  /** Slots already admitted but still launching. */
  private readonly reserved = new Set<string>()
  private readonly logins = new Map<string, LoginRequest>()
  private readonly loginWaiters = new Set<() => void>()
  private launch: Promise<LaunchPlan> | null = null
  private shared: Promise<Browser> | null = null

  constructor(deps: SessionsDeps) {
    this.deps = deps
  }

  /** Whether this machine can show the in-app browser. */
  get hasDesk(): boolean {
    return this.deps.desk !== undefined
  }

  /**
   * Makes the in-app browser's window fill a screen of this size. The desk has no window manager, so
   * the window does not follow the screen by itself.
   */
  async fitDesk(width: number, height: number): Promise<boolean> {
    const session = this.list().find(open => open.profile === DESK_PROFILE)
    const page = session?.context.pages()[0]
    if (session === undefined || page === undefined) return false
    const clamp = (value: number, low: number, high: number) => Math.round(Math.min(high, Math.max(low, value)))
    const cdp = await session.context.newCDPSession(page)
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget')
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: 0, top: 0, width: clamp(width, 320, 3840), height: clamp(height, 240, 2400) } })
    } finally {
      await cdp.detach().catch(() => {})
    }
    return true
  }

  /** The in-app browser: opened, or the one already open. */
  openDesk(caller: Caller, chat?: string): Promise<Session> {
    return this.open({ caller, name: DESK_PROFILE, profile: DESK_PROFILE, visible: true, ...chat === undefined ? {} : { chat } })
  }

  private plan(): Promise<LaunchPlan> {
    this.launch ??= this.deps.plan().catch((error: unknown) => {
      this.launch = null
      throw error
    })
    return this.launch
  }

  /** How Chromium is isolated on this machine; null until the first launch has worked it out. */
  async isolation(): Promise<LaunchPlan['isolation'] | null> {
    return this.launch === null ? null : (await this.launch).isolation
  }

  list(scope?: string): Session[] {
    return [...this.byKey.values()].filter(session => scope === undefined || session.scope === scope || (scope === 'owner' && session.profile !== null))
  }

  byId(id: string): Session | undefined {
    return [...this.byKey.values()].find(session => session.id === id)
  }

  /** Attaches to the named session, or starts it. */
  async open(request: OpenRequest): Promise<Session> {
    const { caller, profile } = request
    if (request.visible === true && (caller.kind !== 'owner' || profile !== DESK_PROFILE || this.deps.desk === undefined)) {
      throw new BrowserRefused('The in-app browser is the owner\'s, and this machine has no display for it.')
    }
    if (profile !== undefined) {
      if (!PROFILE_NAME.test(profile)) throw new BrowserRefused('A profile name is lowercase letters, digits and dashes.')
      if (caller.kind === 'worker' && !this.deps.settings.workerProfiles.includes(profile)) {
        throw new BrowserRefused(`Background work may not use the logged-in profile "${profile}". The owner can allow it in the browser settings.`)
      }
    } else if (!SESSION_NAME.test(request.name)) {
      throw new BrowserRefused('A session name is letters, digits, dots, dashes and underscores.')
    }
    const key = profile === undefined ? `${caller.scope}/${request.name}` : `profile/${profile}`
    const existing = this.byKey.get(key)
    if (existing) {
      existing.lastUsed = Date.now()
      return existing
    }
    const pending = this.opening.get(key)
    if (pending) return pending
    const starting = this.start(key, request).finally(async () => {
      this.reserved.delete(key)
      this.opening.delete(key)
      if (profile === undefined) await this.stopUnusedBrowser()
    })
    this.opening.set(key, starting)
    return starting
  }

  private async start(key: string, request: OpenRequest): Promise<Session> {
    await this.admit(key)
    const plan = await this.plan()
    const { caller, profile } = request
    const reach: Reach = caller.kind === 'owner' ? { kind: 'open' } : { kind: 'limited', hosts: this.deps.settings.workerHosts }
    const proxy = await startProxy({
      reach,
      blockedPorts: this.deps.blockedPorts,
      onBlocked: (host, port, reason) => this.deps.audit('connection-blocked', { session: key, host, port, reason }),
    })
    let context: BrowserContext
    try {
      context = profile === undefined ? await this.throwawayContext(plan, proxy) : await this.profileContext(plan, proxy, profile, request.visible === true)
    } catch (error) {
      await proxy.close()
      throw error
    }
    const id = randomBytes(6).toString('hex')
    const outputDir = join(this.deps.paths.outputDir, id)
    let bridge: PlaywrightBridge
    try {
      mkdirSync(outputDir, { recursive: true })
      bridge = await PlaywrightBridge.open(async () => context, outputDir)
    } catch (error) {
      await context.close().catch(() => {})
      await proxy.close().catch(() => {})
      rmSync(outputDir, { recursive: true, force: true })
      throw error
    }
    const session: Session = {
      id, scope: profile === undefined ? caller.scope : 'profile', name: profile ?? request.name, profile: profile ?? null,
      openedAt: Date.now(), lastUsed: Date.now(), chat: request.chat ?? null, agentAt: 0,
      context, bridge, view: new LiveView(context), wheel: request.wheel ?? 'agent', queue: Promise.resolve(),
    }
    this.byKey.set(key, session)
    this.reserved.delete(key)
    context.once('close', () => void this.forget(key, session, proxy, outputDir))
    this.closers.set(session.id, async () => {
      await bridge.close()
      await context.close().catch(() => {})
      await this.forget(key, session, proxy, outputDir)
    })
    this.deps.audit('session-opened', { session: key, id, profile: profile ?? null, caller: caller.kind })
    if (request.url !== undefined) {
      const page = context.pages()[0] ?? await context.newPage()
      await page.goto(request.url, { timeout: NAVIGATION_TIMEOUT_MS }).catch(() => {})
    }
    return session
  }

  private readonly closers = new Map<string, () => Promise<void>>()

  private async forget(key: string, session: Session, proxy: FilterProxy, outputDir: string): Promise<void> {
    if (this.byKey.get(key) !== session) return
    this.byKey.delete(key)
    this.closers.delete(session.id)
    session.view.stop()
    // A login the owner walked away from can be picked up again.
    const login = session.profile === null ? undefined : this.logins.get(session.profile)
    if (login?.status === 'in-progress') login.status = 'waiting'
    await proxy.close().catch(() => {})
    rmSync(outputDir, { recursive: true, force: true })
    this.deps.audit('session-closed', { session: key, id: session.id })
    if (session.profile === DESK_PROFILE) await this.deps.desk?.stop()
    await this.stopUnusedBrowser()
  }

  private async stopUnusedBrowser(): Promise<void> {
    if ([...this.opening.keys()].some(key => !key.startsWith('profile/'))) return
    if (![...this.byKey.values()].some(open => open.profile === null)) await this.stopShared()
  }

  private async stopShared(): Promise<void> {
    const shared = this.shared
    this.shared = null
    await (await shared?.catch(() => null))?.close().catch(() => {})
  }

  private launchOptions(plan: LaunchPlan) {
    return { executablePath: plan.executablePath, args: [...plan.args], chromiumSandbox: plan.chromiumSandbox, env: { ...plan.env }, headless: true }
  }

  private async throwawayContext(plan: LaunchPlan, proxy: FilterProxy): Promise<BrowserContext> {
    const { chromium } = await import('playwright-core')
    const options = this.launchOptions(plan)
    if (this.deps.settings.lean) options.args = [...options.args.filter(arg => !arg.startsWith('--renderer-process-limit')), ...LEAN_ARGS]
    if (!this.shared) {
      const launching = chromium.launch(options).then((browser) => {
        browser.once('disconnected', () => {
          if (this.shared === launching) this.shared = null
        })
        return browser
      }).catch((error: unknown) => {
        if (this.shared === launching) this.shared = null
        throw error
      })
      this.shared = launching
    }
    const browser = await this.shared
    return browser.newContext({ viewport: VIEWPORT, proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: '<-loopback>' } })
  }

  private async profileContext(plan: LaunchPlan, proxy: FilterProxy, profile: string, visible: boolean): Promise<BrowserContext> {
    const { chromium } = await import('playwright-core')
    const data = join(this.deps.paths.profilesDir, profile, 'data')
    mkdirSync(data, { recursive: true, mode: 0o700 })
    const options = {
      ...this.launchOptions(plan),
      executablePath: plan.executableFor(data),
      viewport: VIEWPORT,
      proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: '<-loopback>' },
    }
    const desk = this.deps.desk
    if (!visible || desk === undefined) return chromium.launchPersistentContext(data, options)
    // A real window filling the desk, its own tabs and address bar included, like the owner's Chrome.
    await desk.start()
    return chromium.launchPersistentContext(data, {
      ...options,
      headless: false,
      viewport: null,
      env: { ...options.env, ...desk.env },
      // Over a remote screen every smooth-scroll step is a frame to encode and send: scroll in one jump.
      args: [...options.args, '--window-position=0,0', `--window-size=${desk.size.width},${desk.size.height}`, '--no-default-browser-check', '--test-type', '--disable-smooth-scrolling'],
    })
  }

  /** Makes sure one more session fits, closing a long-unused one if that is what it takes. */
  private async admit(key: string): Promise<void> {
    const { maxSessions, minFreeMb } = this.deps.settings
    // Reserve in the same synchronous turn as the capacity check.
    const reserve = (reading: MachineReading) => {
      if (this.byKey.size + this.reserved.size >= maxSessions ||
        reading.memory.availableMb - (1 + this.reserved.size) * SESSION_COST_MB < minFreeMb) return false
      this.reserved.add(key)
      return true
    }
    let reading = await this.deps.read()
    if (reserve(reading)) return
    const idle = [...this.byKey.values()].filter(s => s.wheel === 'agent' && Date.now() - s.lastUsed >= EVICT_AFTER_MS).sort((a, b) => a.lastUsed - b.lastUsed)[0]
    if (idle) {
      await this.close(idle.id)
      reading = await this.deps.read()
      if (reserve(reading)) return
    }
    throw new BrowserRefused(`There is no room for another browser session right now (${this.byKey.size} open, ${this.reserved.size} starting, limit ${maxSessions}). Machine: ${summary(reading)} Close a session with browser_session_close, or tell the owner this machine is too busy.`)
  }

  /** Runs one tool call on the session, after any call already running on it. */
  run<T>(session: Session, work: () => Promise<T>): Promise<T> {
    const next = session.queue.catch(() => {}).then(() => {
      session.lastUsed = Date.now()
      return work()
    })
    session.queue = next
    return next
  }

  async close(id: string): Promise<boolean> {
    const closer = this.closers.get(id)
    if (closer === undefined) return false
    await closer()
    return true
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.closers.keys()].map(id => this.close(id)))
    await this.stopShared()
  }

  /** Closes sessions nobody has used or watched for the configured time. */
  async reap(now: number = Date.now()): Promise<void> {
    const limit = this.deps.settings.idleMinutes * 60_000
    for (const session of [...this.byKey.values()]) {
      if (now - session.lastUsed >= limit) await this.close(session.id)
    }
  }

  // ---- Logged-in profiles

  profiles(): ProfileInfo[] {
    const dir = this.deps.paths.profilesDir
    if (!existsSync(dir)) return []
    return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && PROFILE_NAME.test(entry.name)).map((entry) => {
      const meta = this.readMeta(entry.name)
      return { name: entry.name, loggedInAt: meta.loggedInAt ?? null, site: meta.site ?? null, open: this.byKey.has(`profile/${entry.name}`) }
    })
  }

  private metaFile(profile: string): string {
    return join(this.deps.paths.profilesDir, profile, 'meta.json')
  }

  private readMeta(profile: string): { loggedInAt?: string, site?: string } {
    try {
      return JSON.parse(readFileSync(this.metaFile(profile), 'utf8')) as { loggedInAt?: string, site?: string }
    } catch {
      return {}
    }
  }

  async deleteProfile(profile: string): Promise<void> {
    if (!PROFILE_NAME.test(profile)) throw new BrowserRefused('That is not a profile name.')
    const open = this.byKey.get(`profile/${profile}`)
    if (open) await this.close(open.id)
    this.logins.delete(profile)
    rmSync(join(this.deps.paths.profilesDir, profile), { recursive: true, force: true })
    this.deps.audit('profile-deleted', { profile })
  }

  loginRequests(): LoginRequest[] {
    return [...this.logins.values()]
  }

  /** An agent asks the owner to log in. Nothing starts until the owner opens it. */
  requestLogin(profile: string, url: string, reason: string): LoginRequest {
    if (!PROFILE_NAME.test(profile)) throw new BrowserRefused('A profile name is lowercase letters, digits and dashes.')
    const request: LoginRequest = { profile, url, reason, at: new Date().toISOString(), status: 'waiting' }
    this.logins.set(profile, request)
    this.deps.audit('login-requested', { profile, url, reason })
    this.wakeLoginWaiters()
    return request
  }

  /** The owner takes the wheel of the profile's browser, at `url`. */
  async startLogin(caller: Caller, profile: string, url: string): Promise<Session> {
    const session = await this.open({ caller, name: profile, profile, url, wheel: 'owner' })
    session.wheel = 'owner'
    const request = this.logins.get(profile)
    if (request) request.status = 'in-progress'
    else this.logins.set(profile, { profile, url, reason: 'Started by the owner.', at: new Date().toISOString(), status: 'in-progress' })
    this.deps.audit('login-started', { profile, url })
    return session
  }

  /** The owner is finished: agents may use the profile again. No page content is recorded. */
  finishLogin(profile: string, outcome: 'done' | 'declined'): void {
    const session = this.byKey.get(`profile/${profile}`)
    if (session) session.wheel = 'agent'
    const request = this.logins.get(profile)
    if (request) request.status = outcome
    if (outcome === 'done') {
      const site = request === undefined ? null : hostOf(request.url)
      writeFileSync(this.metaFile(profile), JSON.stringify({ loggedInAt: new Date().toISOString(), site }), { mode: 0o600 })
    }
    this.deps.audit('login-finished', { profile, outcome })
    this.wakeLoginWaiters()
  }

  private wakeLoginWaiters(): void {
    for (const wake of this.loginWaiters) wake()
    this.loginWaiters.clear()
  }

  /** Waits for the owner to finish or decline; answers `waiting` if the time runs out first. */
  async waitForLogin(profile: string, timeoutMs: number, signal?: AbortSignal): Promise<LoginRequest['status'] | 'none'> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const request = this.logins.get(profile)
      if (request === undefined) return 'none'
      if (request.status === 'done' || request.status === 'declined') return request.status
      const left = deadline - Date.now()
      if (left <= 0 || signal?.aborted) return request.status
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.loginWaiters.add(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

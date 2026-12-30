import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { PlaywrightBridge, type ToolResult } from './bridge.ts'
import { ChromeUnavailable, type ChromeWhich } from './site-chrome.ts'

/**
 * Chrome on the owner's machine, beside the server's own Chromium: `own` is the owner's everyday
 * Chrome (app chats work in their real tabs while they watch), `local` the laptop browser (a Chrome
 * with daemon's own profile, for automations), `cloud` the cloud Chrome on the server (`cloud-chrome.ts`).
 * One CDP connection per browser, machine and caller kind is
 * shared; each agent gets its own Playwright MCP over it, so each keeps its own current tab. With
 * several of the owner's computers linked, each chat picks one (`machine-choice.ts`), so two chats
 * can work on two computers at once.
 *
 * Nothing here closes the owner's context or tabs: an agent leaving closes only its MCP, and
 * shutting down only disconnects (`browser.close()` on a CDP connection leaves Chrome running).
 */

/** Which Chrome: the owner's own or the laptop browser (over the site link), or the cloud Chrome on the server. */
export type BrowserKind = ChromeWhich | 'cloud'

/** `site` names the computer for `own` and `local`; null lets the connector pick (and is ignored for `cloud`). */
export type Connect = (request: { readonly which: BrowserKind, readonly caller: 'owner' | 'worker', readonly site: string | null }) => Promise<{ browser: Browser, site: string }>

/** A failed attach is not retried on every call; an explicit open always retries. */
const RETRY_AFTER_MS = 30_000
/** Nobody clicked Allow: agents do not stand at Chrome's door again for a while (Connect on the Computer page still does). */
const ALLOW_RETRY_MS = 10 * 60_000
/** Playwright MCP's words when a tab it knew was closed under it (the owner closed it, or Chrome did). */
const GONE = /Target page, context or browser has been closed/

/** How long one tab may take to say its title before the tab list goes on without it. */
const TITLE_MS = 2000

/**
 * Playwright MCP reads every tab's title (by running script in the page) for each tab list, so one
 * tab that never answers (busy, half-loaded, a page Chrome keeps to itself) would hang every call.
 * In the owner's Chrome a title that is late is left empty instead.
 */
export function boundTitles(context: BrowserContext, ms = TITLE_MS): void {
  const bound = (page: Page) => {
    const title = page.title.bind(page)
    page.title = () => Promise.race([title(), new Promise<string>(resolve => setTimeout(resolve, ms, '').unref())])
  }
  for (const page of context.pages()) bound(page)
  context.on('page', bound)
}

const gone = (result: ToolResult) => result.isError === true && result.content.some(part => GONE.test(String((part as { text?: unknown }).text ?? '')))

interface Link {
  readonly browser: Browser
  readonly site: string
  /** The owner's tabs as they were when daemon attached. */
  readonly before: ReadonlySet<Page>
}

export interface ChromeTarget {
  readonly which: BrowserKind
  readonly site: string
  readonly context: BrowserContext
  /** Replaced when it holds a tab that went away (see `call`). */
  bridge: PlaywrightBridge
  readonly outputDir: string
  readonly before: ReadonlySet<Page>
  queue: Promise<unknown>
}

/** One browser on one machine; the cloud Chrome is always the server's. */
const slot = (which: BrowserKind, site: string | null) => `${which}@${which === 'cloud' ? '' : site ?? ''}`

export const BROWSER_WORDS: Record<BrowserKind, string> = { own: 'your Chrome', local: 'the laptop browser', cloud: 'the cloud Chrome' }

export class YourChrome {
  private readonly connect: Connect
  private readonly outputDir: string
  private readonly now: () => number
  private readonly links = new Map<string, Promise<Link>>()
  /** By browser and machine (`slot`). */
  private readonly failures = new Map<string, { at: number, reason: string, quiet: boolean }>()
  private readonly targets = new Set<ChromeTarget>()
  private readonly ownContexts = new Map<ChromeTarget, BrowserContext>()
  /** The machine each browser slot is connected on, while it is. */
  private readonly connected = new Map<string, string>()

  constructor(deps: { connect: Connect, outputDir: string, now?: () => number }) {
    this.connect = deps.connect
    this.outputDir = deps.outputDir
    this.now = deps.now ?? Date.now
  }

  /** In words, per browser on `site` (the cloud Chrome is the server's): connected, why not, or not tried yet. */
  status(site: string | null = null): Record<BrowserKind, string> {
    const words = (which: BrowserKind) => {
      const failure = this.failures.get(slot(which, site))
      const on = this.connected.get(slot(which, site))
      if (on !== undefined) return `connected on ${on}`
      return failure === undefined ? 'not used yet' : `not available: ${failure.reason}`
    }
    return { own: words('own'), local: words('local'), cloud: words('cloud') }
  }

  /** Whether an attach without `force` would only repeat a recent failure. */
  recentlyFailed(which: BrowserKind, site: string | null = null): ChromeUnavailable | null {
    const failure = this.failures.get(slot(which, site))
    const wait = /click(s)? Allow/.test(failure?.reason ?? '') ? ALLOW_RETRY_MS : RETRY_AFTER_MS
    return failure !== undefined && this.now() - failure.at < wait ? new ChromeUnavailable(failure.reason, failure.quiet) : null
  }

  /** Whether a connection to this browser (on `site`) is up right now. */
  isConnected(which: BrowserKind, site: string | null = null): boolean {
    return this.connected.has(slot(which, site))
  }

  /** False once the target was released, also when its Chrome dropped the connection under it. */
  holds(target: ChromeTarget): boolean {
    return this.targets.has(target)
  }

  private link(request: Parameters<Connect>[0]): Promise<Link> {
    const at = slot(request.which, request.site)
    const key = `${at}|${request.caller}`
    let link = this.links.get(key)
    if (link === undefined) {
      link = this.connect(request).then(({ browser, site }) => {
        this.connected.set(at, site)
        browser.once('disconnected', () => {
          this.links.delete(key)
          if (![...this.links.keys()].some(k => k.startsWith(`${at}|`))) this.connected.delete(at)
          for (const target of [...this.targets]) if (target.context.browser() === browser) void this.release(target)
        })
        const context = browser.contexts()[0]
        if (context !== undefined) boundTitles(context)
        return { browser, site, before: new Set(context?.pages() ?? []) }
      })
      link.catch(() => this.links.delete(key))
      this.links.set(key, link)
    }
    return link
  }

  /** A target for one agent on `site`; throws ChromeUnavailable with the reason in words. */
  async attach(which: BrowserKind, caller: 'owner' | 'worker', force = false, site: string | null = null): Promise<ChromeTarget> {
    const recent = force ? null : this.recentlyFailed(which, site)
    if (recent !== null) throw recent
    let link: Link
    try {
      link = await this.link({ which, caller, site: which === 'cloud' ? null : site })
    } catch (error) {
      const failure = error instanceof ChromeUnavailable ? error : new ChromeUnavailable('daemon could not reach Chrome.', true)
      this.failures.set(slot(which, site), { at: this.now(), reason: failure.message, quiet: failure.quiet })
      throw failure
    }
    this.failures.delete(slot(which, site))
    // Background work gets a context of its own in daemon's browsers; the owner's agents work in the profile's tabs.
    const isolated = which !== 'own' && caller === 'worker'
    const shared = link.browser.contexts()[0]
    const context = isolated || shared === undefined ? await link.browser.newContext() : shared
    const dir = join(this.outputDir, `chrome-${which}-${Math.random().toString(36).slice(2, 10)}`)
    mkdirSync(dir, { recursive: true })
    const bridge = await PlaywrightBridge.open(async () => context, dir)
    const target: ChromeTarget = { which, site: link.site, context, bridge, outputDir: dir, before: context === shared ? link.before : new Set(), queue: Promise.resolve() }
    this.targets.add(target)
    if (context !== shared) this.ownContexts.set(target, context)
    return target
  }

  /** Runs one tool call on the target, after any call already running on it. */
  run<T>(target: ChromeTarget, work: () => Promise<T>): Promise<T> {
    const next = target.queue.catch(() => {}).then(work)
    target.queue = next
    return next
  }

  /**
   * One tool call in the owner's browser. The owner keeps using that Chrome, so a tab the agent's MCP
   * knew can close under it; then the call is answered by a fresh MCP over the same context, once.
   */
  call(target: ChromeTarget, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    return this.run(target, async () => {
      const first = await target.bridge.call(name, args).catch((error: unknown) => {
        if (GONE.test(String(error))) return { content: [{ type: 'text', text: String(error) }], isError: true }
        throw error
      })
      if (!gone(first) || target.context.browser()?.isConnected() === false) return first
      const stale = target.bridge
      target.bridge = await PlaywrightBridge.open(async () => target.context, target.outputDir)
      void stale.close()
      return target.bridge.call(name, args)
    })
  }

  /** The agent is done: its MCP goes; a context daemon made for it closes; the owner's tabs stay. */
  async release(target: ChromeTarget): Promise<void> {
    if (!this.targets.delete(target)) return
    await target.bridge.close()
    await this.ownContexts.get(target)?.close().catch(() => {})
    this.ownContexts.delete(target)
  }

  /** Disconnects from every Chrome; Chrome itself and the owner's tabs stay. */
  async closeAll(): Promise<void> {
    for (const target of [...this.targets]) await this.release(target)
    const links = [...this.links.values()]
    this.links.clear()
    this.connected.clear()
    for (const link of links) await (await link.catch(() => null))?.browser.close().catch(() => {})
  }
}

/** Why this call may not run in the owner's Chrome, or null when it may. */
export function chromeRefusal(target: ChromeTarget, name: string, args: Record<string, unknown>): string | null {
  if (name === 'browser_resize') return `Resizing is off in ${BROWSER_WORDS[target.which]}: it would squeeze the owner's window.`
  if (name !== 'browser_tabs' || args.action !== 'close') return null
  if (typeof args.index !== 'number') return 'Name the index of a tab you opened (browser_tabs list shows them); daemon does not close the owner\'s tabs.'
  const page = target.context.pages()[args.index]
  if (page !== undefined && target.before.has(page)) return 'That tab was open before you started; daemon does not close the owner\'s tabs.'
  return null
}

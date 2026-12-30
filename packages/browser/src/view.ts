import type { BrowserContext, CDPSession, Page } from 'playwright-core'

/**
 * The owner's live view of a session: JPEG frames from Chromium's screencast and input sent back to
 * the page. It runs only while someone is watching, and stops a few seconds after the last poll.
 */

export interface Frame {
  readonly seq: number
  readonly data: Buffer
  readonly width: number
  readonly height: number
}

export type InputEvent =
  | { readonly t: 'move' | 'down' | 'up', readonly x: number, readonly y: number, readonly button?: 'left' | 'middle' | 'right' }
  | { readonly t: 'wheel', readonly dx: number, readonly dy: number }
  | { readonly t: 'key-down' | 'key-up', readonly key: string }
  | { readonly t: 'text', readonly text: string }

export type HistoryAction = 'back' | 'forward' | 'reload'

export interface Tab {
  readonly index: number
  readonly url: string
  readonly title: string
  readonly active: boolean
}

const IDLE_STOP_MS = 8000
const POLL_WAIT_MS = 10_000
const JPEG_QUALITY = 60
const MAX_WIDTH = 1280
const MAX_HEIGHT = 800
/** The page sizes a side panel may ask for: narrower than this, sites switch to their phone layout. */
const FIT = { minWidth: 480, maxWidth: 1600, minHeight: 320, maxHeight: 1200 }

export class LiveView {
  private readonly context: BrowserContext
  private page: Page | null = null
  /** The tab the owner picked; a tab opened later takes over, as it would in a desktop browser. */
  private chosen: Page | null = null
  private cdp: CDPSession | null = null
  private frame: Frame | null = null
  private seq = 0
  private transitions = Promise.resolve()
  private watchers = 0
  private stopped = false
  private idleTimer: NodeJS.Timeout | undefined
  private readonly waiters = new Set<() => void>()
  /** The size the watching panel asked for, which later tabs open at too; null keeps the session's own. */
  private fitted: { width: number, height: number } | null = null

  constructor(context: BrowserContext) {
    this.context = context
    context.on('page', (page) => {
      this.chosen = null
      this.refreshTab()
      if (this.fitted !== null) void page.setViewportSize(this.fitted).catch(() => {})
    })
  }

  /** A resize, tab switch and multiple viewers can request the same stream concurrently. */
  private follow(force = false): Promise<void> {
    const next = this.transitions.then(async () => {
      if (this.stopped) return
      const page = this.activePage()
      if (!force && page === this.page) return
      await this.stopStream()
      if (page === null || this.stopped) return
      try {
        await this.startStream(page)
      } catch (error) {
        await this.stopStream()
        throw error
      }
    })
    this.transitions = next.catch(() => {})
    return next
  }

  private refreshTab(): void {
    if (this.watchers > 0) void this.follow().catch(() => {})
  }

  /**
   * Lays every tab out at the watcher's size, like a browser pane, so the page fills it at full scale.
   * The same size again is a no-op unless `force` (the watcher saw a picture of another size).
   */
  async fit(width: number, height: number, force = false): Promise<{ width: number, height: number }> {
    const clamp = (value: number, low: number, high: number) => Math.round(Math.min(high, Math.max(low, value)))
    const size = { width: clamp(width, FIT.minWidth, FIT.maxWidth), height: clamp(height, FIT.minHeight, FIT.maxHeight) }
    if (!force && this.fitted !== null && this.fitted.width === size.width && this.fitted.height === size.height) return size
    this.fitted = size
    await Promise.all(this.context.pages().map(page => page.setViewportSize(size).catch(() => {})))
    // A running screencast keeps the shape it started with, which would skew the picture and every
    // click mapped through it, so it restarts at the new size (and sends a first picture at once).
    if (this.page !== null || this.watchers > 0) await this.follow(true)
    return size
  }

  private publish(data: Buffer, width: number, height: number): void {
    this.frame = { seq: ++this.seq, data, width, height }
    for (const wake of this.waiters) wake()
    this.waiters.clear()
  }

  private activePage(): Page | null {
    const pages = this.context.pages()
    return this.chosen !== null && pages.includes(this.chosen) ? this.chosen : pages.at(-1) ?? null
  }

  private async startStream(page: Page): Promise<void> {
    this.page = page
    const cdp = await this.context.newCDPSession(page)
    if (this.stopped || this.page !== page) {
      await cdp.detach().catch(() => {})
      return
    }
    this.cdp = cdp
    cdp.on('Page.screencastFrame', (event) => {
      if (cdp !== this.cdp || page !== this.activePage()) return
      // The frame's metadata gives the emulated screen, which stays at the session's first size; input
      // is placed in the page's viewport, so that is the size a frame is labelled with.
      const size = page.viewportSize() ?? { width: event.metadata.deviceWidth, height: event.metadata.deviceHeight }
      this.publish(Buffer.from(event.data, 'base64'), size.width, size.height)
      void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
    })
    // Every frame: skipping alternate ones loses the last paint of a page that settles in one frame, and
    // the watcher fetches only the latest frame anyway.
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: JPEG_QUALITY, maxWidth: MAX_WIDTH, maxHeight: MAX_HEIGHT, everyNthFrame: 1 })
    // The screencast only sends changes, so a page that is sitting still needs one picture to start from.
    const size = page.viewportSize() ?? { width: MAX_WIDTH, height: MAX_HEIGHT }
    if (!this.frame && cdp === this.cdp) {
      const first = await page.screenshot({ type: 'jpeg', quality: JPEG_QUALITY, timeout: 3000 }).catch(() => null)
      if (first !== null && !this.frame && this.cdp === cdp && this.activePage() === page) this.publish(first, size.width, size.height)
    }
  }

  private async stopStream(): Promise<void> {
    const cdp = this.cdp
    this.cdp = null
    this.page = null
    this.frame = null
    if (cdp === null) return
    await cdp.send('Page.stopScreencast').catch(() => {})
    await cdp.detach().catch(() => {})
  }

  /** The idle timeout starts when the last poll ends. A quiet poll can outlast it. */
  async next(after: number, signal: AbortSignal): Promise<Frame | null> {
    if (this.stopped || signal.aborted) return null
    clearTimeout(this.idleTimer)
    this.watchers++
    try {
      await this.follow()
      if (this.stopped || signal.aborted) return null
      return await this.waitForFrame(after, signal)
    } finally {
      if (--this.watchers === 0 && !this.stopped) {
        this.idleTimer = setTimeout(() => void this.stopStream(), IDLE_STOP_MS)
        this.idleTimer.unref()
      }
    }
  }

  private async waitForFrame(after: number, signal: AbortSignal): Promise<Frame | null> {
    if (this.frame !== null && this.frame.seq > after) return this.frame
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, POLL_WAIT_MS)
      this.waiters.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
    return this.frame !== null && this.frame.seq > after ? this.frame : null
  }

  /** Plays the owner's input into the page, in order. A key the browser does not know is skipped. */
  async input(events: readonly InputEvent[]): Promise<void> {
    const page = this.activePage()
    if (page === null) return
    for (const event of events) {
      try {
        if (event.t === 'move') await page.mouse.move(event.x, event.y)
        else if (event.t === 'down' || event.t === 'up') {
          await page.mouse.move(event.x, event.y)
          await page.mouse[event.t]({ button: event.button ?? 'left' })
        } else if (event.t === 'wheel') await page.mouse.wheel(event.dx, event.dy)
        else if (event.t === 'key-down') await page.keyboard.down(event.key)
        else if (event.t === 'key-up') await page.keyboard.up(event.key)
        else if (event.t === 'text') await page.keyboard.insertText(event.text)
      } catch {
        // Unknown key names and pages closing mid-event are not worth failing the batch for.
      }
    }
  }

  async navigate(url: string): Promise<void> {
    const page = this.activePage() ?? await this.context.newPage()
    await page.goto(url, { timeout: 30_000 }).catch(() => {})
  }

  /** Back, forward or reload in the tab being shown; a page that never settles is left loading. */
  async history(action: HistoryAction): Promise<void> {
    const page = this.activePage()
    if (page === null) return
    const options = { timeout: 30_000 }
    const step = action === 'back' ? page.goBack(options) : action === 'forward' ? page.goForward(options) : page.reload(options)
    await step.catch(() => {})
  }

  /** Every tab of the session, in the order they opened. */
  async tabs(): Promise<Tab[]> {
    const active = this.activePage()
    return Promise.all(this.context.pages().map(async (page, index) => ({
      index, url: page.url(), title: await page.title().catch(() => ''), active: page === active,
    })))
  }

  /** Show tab `index`; false when it has closed. */
  choose(index: number): boolean {
    const page = this.context.pages()[index]
    if (page === undefined) return false
    this.chosen = page
    this.refreshTab()
    return true
  }

  /** The tab being shown. */
  location(): { url: string } {
    return { url: this.activePage()?.url() ?? 'about:blank' }
  }

  stop(): void {
    this.stopped = true
    for (const wake of this.waiters) wake()
    clearTimeout(this.idleTimer)
    void this.stopStream()
  }
}

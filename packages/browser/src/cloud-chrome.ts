import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Browser } from 'playwright-core'
import { ChromeUnavailable } from './site-chrome.ts'

/**
 * daemon's cloud Chrome: a plain Google Chrome on this server (neko's image, `cloud-chrome/install.sh`),
 * which the owner uses from the app anywhere (neko streams it over WebRTC) and agents drive over
 * DevTools. The install script writes where its DevTools are and the password the app's panel signs
 * in with; without that file there is no cloud Chrome.
 */

export interface CloudChrome {
  /** Chrome's DevTools, on this server's loopback. */
  readonly cdp: string
  /** Where neko's web client is served on the app's origin, behind the link-key gate. */
  readonly path: string
  readonly password: string
  /** neko's own API on loopback (screen size); absent on an install from before native resolution. */
  readonly api?: string
  /** The folder Chrome reads its device scale from at start (`scale`), writable by this service. */
  readonly view?: string
}

const CONNECT_MS = 15_000
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+(\/[\w/-]*)?$/
/** The largest screen neko's X server takes (its dummy driver's video memory) and the smallest worth showing. */
const MAX = { width: 3840, height: 2160 }
const MIN = { width: 320, height: 240 }
/** Frame rates the panel offers; the stream runs at the screen's rate (cloud-chrome/neko.yaml). Owner: 60 is enough, 30 the floor. */
const RATE = { min: 30, max: 60, fallback: 45 }

export function readCloudChrome(file: string): CloudChrome | null {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<CloudChrome>
    if (typeof value.cdp !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(value.cdp)) return null
    if (typeof value.path !== 'string' || !value.path.startsWith('/') || typeof value.password !== 'string' || value.password === '') return null
    const api = typeof value.api === 'string' && LOOPBACK.test(value.api) ? { api: value.api.replace(/\/$/, '') } : {}
    const view = typeof value.view === 'string' && value.view.startsWith('/') ? { view: value.view } : {}
    return { cdp: value.cdp, path: value.path, password: value.password, ...api, ...view }
  } catch {
    return null
  }
}

export async function connectCloudChrome(cloud: CloudChrome): Promise<{ browser: Browser, site: string }> {
  const { chromium } = await import('playwright-core')
  try {
    return { browser: await chromium.connectOverCDP(cloud.cdp, { timeout: CONNECT_MS }), site: 'the server' }
  } catch {
    throw new ChromeUnavailable('The cloud Chrome is not running on the server right now.')
  }
}

/** The screen in device pixels, its frame rate, and Chrome's zoom (`--force-device-scale-factor`). */
export interface Screen { width: number, height: number, rate: number, scale: number }

/**
 * The narrowest page Chrome lays out for a viewer: a desktop width where a mouse drives it, and on a
 * touch screen the narrowest window desktop Chrome makes (it clips anything narrower).
 */
const PAGE_WIDTH = { pointer: 1024, touch: 500 }
const SCALE_STEP = 0.25

/**
 * The screen for a viewer whose panel is `width`×`height` CSS pixels at pixel ratio `dpr`: one screen
 * pixel per device pixel, kept inside what X takes, at the frame rate the viewer picked. Chrome's zoom is
 * the viewer's pixel ratio where the panel is wide enough, and lower where it is not, so pages get a
 * desktop layout (or at least Chrome's narrowest window on a phone) instead of a strip; in steps of 0.25,
 * since each new zoom restarts Chrome.
 */
export function nativeScreen(view: { width: number, height: number, dpr: number, rate?: number, touch?: boolean }): Screen {
  const dpr = Number.isFinite(view.dpr) ? Math.min(4, Math.max(1, view.dpr)) : 1
  // Rounded down, so the panel can always hold the screen at one pixel per device pixel. The encoder
  // works in 16-pixel columns and crops the rest (seen live: 900 wide came out 896); 4:2:0 needs an even height.
  const fit = (value: number, step: number, min: number, max: number) => Math.min(max, Math.max(min, Math.floor(value * dpr / step) * step))
  const width = fit(view.width, 16, MIN.width, MAX.width)
  const height = fit(view.height, 2, MIN.height, MAX.height)
  const page = view.touch === true ? PAGE_WIDTH.touch : PAGE_WIDTH.pointer
  const scale = Math.max(1, Math.floor(Math.min(dpr, width / page) / SCALE_STEP) * SCALE_STEP)
  const rate = Number.isFinite(view.rate) ? Math.min(RATE.max, Math.max(RATE.min, Math.round(view.rate!))) : RATE.fallback
  return { width, height, rate, scale }
}

async function nekoScreen(api: string, password: string, size: Omit<Screen, 'scale'>): Promise<void> {
  const login = await fetch(`${api}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'daemon', password }) })
  if (!login.ok) throw new Error(`neko sign-in failed (${login.status})`)
  const { token } = await login.json() as { token?: string }
  const auth = { authorization: `Bearer ${token ?? ''}` }
  try {
    const current = await (await fetch(`${api}/api/room/screen`, { headers: auth })).json() as Partial<Screen>
    if (current.width === size.width && current.height === size.height && current.rate === size.rate) return
    const set = await fetch(`${api}/api/room/screen`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(size) })
    if (!set.ok) throw new Error(`neko refused the screen size (${set.status})`)
  } finally {
    await fetch(`${api}/api/logout`, { method: 'POST', headers: auth }).catch(() => {})
  }
}

const SETTLE_MS = 400
const COMING_BACK_MS = 15_000

/** One fit at a time: two viewers fitting at once interleaved a zoom file write with another's restart. */
let fitting: Promise<unknown> = Promise.resolve()

/**
 * Makes the cloud Chrome's screen the viewer's own device pixels at the chosen frame rate, with
 * Chrome's zoom from `nativeScreen`, so the panel shows it 1:1. A new zoom restarts Chrome (it reads
 * the scale at start; neko's supervisor brings it back maximized with its tabs); a new size only
 * maximizes its windows again.
 */
export function fitCloudChrome(cloud: CloudChrome, view: Parameters<typeof nativeScreen>[0]): Promise<Screen> {
  const run = fitting.then(() => fitOnce(cloud, view))
  fitting = run.catch(() => {})
  return run
}

async function fitOnce(cloud: CloudChrome, view: Parameters<typeof nativeScreen>[0]): Promise<Screen> {
  if (cloud.api === undefined || cloud.view === undefined) throw new Error('This cloud Chrome was installed before native resolution: run cloud-chrome/install.sh again.')
  const screen = nativeScreen(view)
  await nekoScreen(cloud.api, cloud.password, { width: screen.width, height: screen.height, rate: screen.rate })
  writeFileSync(join(cloud.view, 'scale'), `${screen.scale}\n`, { mode: 0o644 })
  const browser = await reachCloudChrome(cloud)
  try {
    const cdp = await browser.newBrowserCDPSession()
    const { targetInfos } = await cdp.send('Target.getTargets')
    const windows = new Set<number>()
    for (const target of targetInfos.filter(t => t.type === 'page')) {
      const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: target.targetId })
      windows.add(windowId)
    }
    for (const windowId of windows) {
      // From maximized to maximized does nothing after a screen change: go through normal.
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } })
    }
    await new Promise(resolve => setTimeout(resolve, SETTLE_MS))
    // Chrome's zoom as it runs, not as the file says: a maximized window is the screen's height in
    // Chrome's own pixels (its width is held at a minimum, its height is not).
    const [first] = windows
    if (first !== undefined) {
      const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId: first })
      const running = Math.round(screen.height / (bounds.height ?? screen.height) * 4) / 4
      if (running !== screen.scale) await cdp.send('Browser.close').catch(() => {})
    }
    return screen
  } finally {
    await browser.close().catch(() => {})
  }
}

/** Chrome's DevTools, waiting out a restart that is under way. */
async function reachCloudChrome(cloud: CloudChrome): Promise<Browser> {
  const until = Date.now() + COMING_BACK_MS
  for (;;) {
    try {
      return (await connectCloudChrome(cloud)).browser
    } catch (error) {
      if (Date.now() > until) throw error
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }
}

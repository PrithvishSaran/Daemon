import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChromeUnavailable, forward, readHeader } from '../src/site-chrome.ts'
import { type Connect, YourChrome, boundTitles, chromeRefusal } from '../src/your-chrome.ts'

/** Owner's Chrome and laptop browser without a real Chrome: what YourChrome reads of them. */

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean()
})

function outputDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-your-chrome-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeChrome() {
  const ownerTabs = [{ name: 'github', title: async () => 'github' }, { name: 'mail', title: async () => 'mail' }] as unknown as Page[]
  const listeners: Array<() => void> = []
  const browser = {
    contexts: () => [context],
    newContext: vi.fn(async () => isolated),
    once: (_event: string, listener: () => void) => listeners.push(listener),
    close: vi.fn(async () => {}),
    isConnected: () => true,
  } as unknown as Browser
  const pages = [...ownerTabs]
  const context = { pages: () => pages, on: () => {}, close: vi.fn(async () => {}), browser: () => browser } as unknown as BrowserContext
  const isolated = { pages: () => [], close: vi.fn(async () => {}), browser: () => browser } as unknown as BrowserContext
  return { browser, context, isolated, pages, ownerTabs, disconnect: () => listeners.forEach(l => l()) }
}

describe('Chrome on the owner\'s machine', () => {
  it('shares one connection per browser and caller kind, and each agent gets its own MCP', async () => {
    const chrome = fakeChrome()
    const connect = vi.fn<Connect>(async () => ({ browser: chrome.browser, site: 'laptop' }))
    const yours = new YourChrome({ connect, outputDir: outputDir() })
    const a = await yours.attach('own', 'owner')
    const b = await yours.attach('own', 'owner')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledWith({ which: 'own', caller: 'owner', site: null })
    expect(a.bridge).not.toBe(b.bridge)
    expect(a.context).toBe(chrome.context)
    expect(yours.status().own).toBe('connected on laptop')
    await yours.attach('own', 'worker')
    expect(connect).toHaveBeenCalledTimes(2)
    await yours.closeAll()
    // Disconnecting only: the owner's context is never closed.
    expect(chrome.context.close).not.toHaveBeenCalled()
    expect(chrome.browser.close).toHaveBeenCalled()
  })

  it('gives background work in the laptop browser a context of its own, and closes only that', async () => {
    const chrome = fakeChrome()
    const yours = new YourChrome({ connect: async () => ({ browser: chrome.browser, site: 'laptop' }), outputDir: outputDir() })
    const worker = await yours.attach('local', 'worker')
    expect(worker.context).toBe(chrome.isolated)
    expect(worker.before.size).toBe(0)
    const owner = await yours.attach('local', 'owner')
    expect(owner.context).toBe(chrome.context)
    await yours.release(worker)
    await yours.release(owner)
    expect(chrome.isolated.close).toHaveBeenCalledTimes(1)
    expect(chrome.context.close).not.toHaveBeenCalled()
  })

  it('gives background work in the cloud Chrome a context of its own too; the owner’s agents share its tabs', async () => {
    const chrome = fakeChrome()
    const yours = new YourChrome({ connect: async () => ({ browser: chrome.browser, site: 'the server' }), outputDir: outputDir() })
    const worker = await yours.attach('cloud', 'worker')
    const owner = await yours.attach('cloud', 'owner')
    expect(worker.context).toBe(chrome.isolated)
    expect(owner.context).toBe(chrome.context)
    expect(yours.isConnected('cloud')).toBe(true)
    expect(yours.status().cloud).toBe('connected on the server')
    await yours.closeAll()
    expect(chrome.context.close).not.toHaveBeenCalled()
  })

  it('remembers a refusal for a while, retries on an explicit open, and reconnects after Chrome goes', async () => {
    let now = 0
    const chrome = fakeChrome()
    const connect = vi.fn<Connect>(async () => { throw new ChromeUnavailable('Chrome is not open with remote debugging on.') })
    const yours = new YourChrome({ connect, outputDir: outputDir(), now: () => now })
    await expect(yours.attach('own', 'owner')).rejects.toThrow(/remote debugging/)
    await expect(yours.attach('own', 'owner')).rejects.toMatchObject({ quiet: false })
    expect(connect).toHaveBeenCalledTimes(1)
    expect(yours.status().own).toMatch(/^not available: Chrome is not open/)
    connect.mockImplementation(async () => ({ browser: chrome.browser, site: 'laptop' }))
    const held = await yours.attach('own', 'owner', true)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(yours.holds(held)).toBe(true)
    chrome.disconnect()
    // An agent still holding the target must not reuse it: its calls answer "browser has been closed".
    expect(yours.holds(held)).toBe(false)
    now += 1
    await yours.attach('own', 'owner')
    expect(connect).toHaveBeenCalledTimes(3)
    await yours.closeAll()
  })

  it('leaves a tab that never says its title out of the wait, new tabs included', async () => {
    const listeners: Array<(page: Page) => void> = []
    const stuck = { title: () => new Promise<string>(() => {}) } as unknown as Page
    const fine = { title: async () => 'GitHub' } as unknown as Page
    const context = { pages: () => [stuck, fine], on: (_e: string, l: (page: Page) => void) => listeners.push(l) } as unknown as BrowserContext
    boundTitles(context, 50)
    expect(await stuck.title()).toBe('')
    expect(await fine.title()).toBe('GitHub')
    const late = { title: () => new Promise<string>(() => {}) } as unknown as Page
    listeners.forEach(l => l(late))
    expect(await late.title()).toBe('')
  })

  it('answers a call through a fresh MCP when a tab it knew was closed under it', async () => {
    const chrome = fakeChrome()
    const yours = new YourChrome({ connect: async () => ({ browser: chrome.browser, site: 'laptop' }), outputDir: outputDir() })
    const target = await yours.attach('own', 'owner')
    const stale = target.bridge
    const closed = { content: [{ type: 'text', text: '### Error\nError: browserBackend.callTool: Target page, context or browser has been closed' }], isError: true }
    stale.call = vi.fn(async () => closed)
    const result = await yours.call(target, 'browser_tabs', { action: 'list' })
    expect(target.bridge).not.toBe(stale)
    // The fresh MCP answered (here it cannot reach the fake page, so it fails differently, not as closed).
    expect(JSON.stringify(result)).not.toMatch(/has been closed/)
    await yours.closeAll()
  })

  it('waits ten minutes before asking at Chrome\'s door again when nobody clicked Allow', async () => {
    let now = 0
    const connect = vi.fn<Connect>(async () => { throw new ChromeUnavailable('Chrome on laptop did not let daemon in. If Chrome shows "Allow remote debugging?", the owner clicks Allow; then try again.') })
    const yours = new YourChrome({ connect, outputDir: outputDir(), now: () => now })
    await expect(yours.attach('own', 'owner')).rejects.toThrow(/Allow/)
    now += 5 * 60_000
    await expect(yours.attach('own', 'owner')).rejects.toThrow(/Allow/)
    expect(connect).toHaveBeenCalledTimes(1)
    now += 6 * 60_000
    await expect(yours.attach('own', 'owner')).rejects.toThrow(/Allow/)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('never closes a tab that was open before daemon came, and never resizes the owner\'s window', async () => {
    const chrome = fakeChrome()
    const yours = new YourChrome({ connect: async () => ({ browser: chrome.browser, site: 'laptop' }), outputDir: outputDir() })
    const target = await yours.attach('own', 'owner')
    chrome.pages.push({ name: 'opened by the agent' } as unknown as Page)
    expect(chromeRefusal(target, 'browser_resize', { width: 800, height: 600 })).toMatch(/squeeze/)
    expect(chromeRefusal(target, 'browser_tabs', { action: 'close', index: 0 })).toMatch(/owner's tabs/)
    expect(chromeRefusal(target, 'browser_tabs', { action: 'close' })).toMatch(/index/)
    expect(chromeRefusal(target, 'browser_tabs', { action: 'close', index: 2 })).toBeNull()
    expect(chromeRefusal(target, 'browser_tabs', { action: 'list' })).toBeNull()
    expect(chromeRefusal(target, 'browser_navigate', { url: 'https://example.com' })).toBeNull()
    await yours.closeAll()
  })
})

describe('the chrome stream on the brain\'s side', () => {
  async function pair(): Promise<{ near: net.Socket, far: net.Socket }> {
    const server = net.createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const accepted = new Promise<net.Socket>(resolve => server.once('connection', resolve))
    const near = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1')
    const far = await accepted
    cleanups.push(() => {
      near.destroy()
      far.destroy()
      server.close()
    })
    return { near, far }
  }

  it('reads the header, keeps the bytes after it, and offers the rest on a one-shot port', async () => {
    const { near, far } = await pair()
    far.write('{"path":"/devtools/browser/abc-123-def"}\nHTTP')
    expect(await readHeader(near)).toEqual({ path: '/devtools/browser/abc-123-def' })
    const url = await forward(near, '/devtools/browser/abc-123-def')
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/abc-123-def$/)
    const client = net.connect(Number(new URL(url).port), '127.0.0.1')
    cleanups.push(() => client.destroy())
    const first = await new Promise<string>(resolve => client.once('data', d => resolve(d.toString())))
    expect(first).toBe('HTTP')
    const back = new Promise<string>(resolve => far.once('data', d => resolve(d.toString())))
    client.write('GET /')
    expect(await back).toBe('GET /')
  })

  it('turns a refusal or a closed stream into words for the agent; not shared is quiet', async () => {
    const refused = await pair()
    refused.far.write('{"refused":"The owner has not shared Chrome on this machine."}\n')
    await expect(readHeader(refused.near)).rejects.toMatchObject({ message: expect.stringMatching(/not shared Chrome/), quiet: true })
    const off = await pair()
    off.far.write('{"refused":"Chrome is not open with remote debugging on."}\n')
    await expect(readHeader(off.near)).rejects.toMatchObject({ quiet: false })
    const closed = await pair()
    closed.far.destroy()
    await expect(readHeader(closed.near)).rejects.toThrow(/closed the connection/)
  })
})

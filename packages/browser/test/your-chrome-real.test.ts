import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { chromium } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type RunningService, startService } from '../src/service.ts'
import type { ChromeShare } from '@daemon/site-link/chrome'
import { chromeExecutable } from '@daemon/site-link/local-chrome'
import { connectHereChrome, forward, readHeader } from '../src/site-chrome.ts'

/**
 * The owner's Chrome, played by a real Chromium with a DevTools port, reached the way the brain
 * reaches a linked machine: a request line, the site's header line, then the DevTools bytes.
 */

/** A real Chrome to play the owner's: the installed one off Linux (Playwright's build may not start there). */
const browserPath = (process.platform === 'linux' ? null : chromeExecutable()) ?? chromium.executablePath()
const installed = existsSync(browserPath) && spawnSync(browserPath, ['--version'], { timeout: 15_000 }).error === undefined

interface Result { content: Array<{ type: string, text?: string }>, isError?: boolean }

async function call(service: RunningService, caller: string, session: { id: string | null, n: number }, method: string, params: unknown): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${service.port}/mcp`, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${service.token}`, 'content-type': 'application/json', 'x-daemon-caller': caller, ...session.id ? { 'mcp-session-id': session.id } : {} },
    body: JSON.stringify({ jsonrpc: '2.0', id: session.n++, method, params }),
  })
  session.id = response.headers.get('mcp-session-id') ?? session.id
  return ((await response.json()) as { result?: unknown }).result
}

function agent(service: RunningService, caller: string) {
  const session = { id: null as string | null, n: 1 }
  const tool = async (name: string, args: Record<string, unknown> = {}) => (await call(service, caller, session, 'tools/call', { name, arguments: args })) as Result
  return {
    start: () => call(service, caller, session, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } }),
    tool,
    text: async (name: string, args: Record<string, unknown> = {}) => (await tool(name, args)).content.map(p => p.text ?? '').join('\n'),
  }
}

describe.skipIf(!installed)('app chats in the owner\'s own Chrome', () => {
  let home: string
  let chrome: ChildProcess
  let devtools: { port: number, path: string }
  let site: net.Server
  let pages: Server
  let pagesPort: number
  let service: RunningService
  const requests: string[] = []
  const machines: Array<string | null> = []
  let activePortFile = ''

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'daemon-your-chrome-real-'))
    pages = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${req.url === '/github' ? 'Owner GitHub' : 'Other'}</title><h1>${req.url === '/github' ? 'You have 3 notifications' : 'Other page'}</h1>`))
    await new Promise<void>(resolve => pages.listen(0, '127.0.0.1', resolve))
    pagesPort = (pages.address() as net.AddressInfo).port
    const profile = join(home, 'chrome-profile')
    mkdirSync(profile, { recursive: true })
    chrome = spawn(browserPath, ['--headless=new', '--no-sandbox', `--user-data-dir=${profile}`, '--remote-debugging-port=0', `http://127.0.0.1:${pagesPort}/github`], { stdio: 'ignore' })
    const file = join(profile, 'DevToolsActivePort')
    activePortFile = file
    for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 100))
    const [port, path] = readFileSync(file, 'utf8').split('\n')
    devtools = { port: Number(port), path: path! }
    // The site link's part: read the request, answer the header, splice to DevTools.
    site = net.createServer((socket) => {
      socket.once('data', (line) => {
        requests.push(line.toString().trim())
        const upstream = net.connect(devtools.port, '127.0.0.1', () => {
          socket.write(`${JSON.stringify({ path: devtools.path })}\n`)
          socket.pipe(upstream)
          upstream.pipe(socket)
        })
        upstream.on('error', () => socket.destroy())
      })
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const sitePort = (site.address() as net.AddressInfo).port
    const paths = resolvePaths({ DAEMON_HOME: join(home, 'daemon') })
    service = await startService(paths, {
      desk: false,
      linked: async () => [{ name: 'laptop', platform: 'linux' }],
      connectChrome: async (request) => {
        const stream = net.connect(sitePort, '127.0.0.1')
        await new Promise(resolve => stream.once('connect', resolve))
        // What connectSiteChrome sends the site; the computer it reached is checked apart.
        machines.push(request.site)
        stream.write(`${JSON.stringify({ which: request.which, caller: request.caller })}\n`)
        const { path } = await readHeader(stream)
        return { browser: await chromium.connectOverCDP(await forward(stream, path)), site: 'laptop' }
      },
    })
  }, 60_000)

  afterAll(async () => {
    await service?.stop()
    chrome?.kill()
    site?.close()
    pages?.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  it('works in the owner\'s open tabs, and keeps their tabs and window as they were', async () => {
    const owner = agent(service, 'owner')
    await owner.start()
    const tabs = await owner.text('browser_tabs', { action: 'list' })
    expect(tabs).toContain('Owner GitHub')
    expect(requests[0]).toBe('{"which":"own","caller":"owner"}')
    expect(machines[0]).toBe('laptop')
    await owner.tool('browser_tabs', { action: 'select', index: 0 })
    expect(await owner.text('browser_snapshot')).toContain('You have 3 notifications')
    expect((await owner.tool('browser_resize', { width: 500, height: 400 })).isError).toBe(true)
    expect(await owner.text('browser_tabs', { action: 'close', index: 0 })).toMatch(/owner's tabs/)
    await owner.tool('browser_tabs', { action: 'new', url: `http://127.0.0.1:${pagesPort}/other` })
    expect(await owner.text('browser_tabs', { action: 'close', index: 1 })).not.toMatch(/owner's tabs/)
    expect(await owner.text('browser_session_list')).toContain('"using": "your Chrome"')
    expect(await owner.text('browser_login_request', { profile: 'github', url: 'https://github.com/login', reason: 'notifications' })).toMatch(/sign in in that tab themselves/)
    expect(await owner.text('browser_session_close')).toMatch(/tabs stay open/)
  }, 60_000)

  it('keeps background work in the server\'s browser unless it picks one', async () => {
    const worker = agent(service, 'worker:0b5f6a0e-1111')
    await worker.start()
    await worker.tool('browser_navigate', { url: `http://127.0.0.1:${pagesPort}/other` })
    expect(await worker.text('browser_session_list')).toContain('"using": "server"')
    expect(requests.filter(r => r.includes('worker'))).toEqual([])
  }, 60_000)

  it('reaches Chrome on the computer daemon itself runs on, with no site link', async () => {
    const share = { allowed: () => ({ background: false }), ownActivePort: activePortFile, local: {} as ChromeShare['local'] }
    const { browser, site } = await connectHereChrome(share, { which: 'own', caller: 'owner' }, 'desk-pc')
    expect(site).toBe('desk-pc')
    const titles = await Promise.all(browser.contexts()[0]!.pages().map(page => page.title()))
    expect(titles).toContain('Owner GitHub')
    await browser.close()
  }, 30_000)

  it('leaves Chrome running with the owner\'s tab when the service stops', async () => {
    await service.stop()
    const again = await chromium.connectOverCDP(`http://127.0.0.1:${devtools.port}`)
    const titles = await Promise.all(again.contexts()[0]!.pages().map(page => page.title()))
    expect(titles).toContain('Owner GitHub')
    await again.close()
  }, 30_000)
})

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { chromium } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromeExecutable } from '@daemon/site-link/local-chrome'
import { type RunningService, startService } from '../src/service.ts'

/** The whole service against real Chromium, spoken to the way agents and the Browser page speak to it. */

/** The browser the service would start here (installed Chrome off Linux, see planLaunch) is present and starts. */
const browserPath = (process.platform === 'linux' ? null : chromeExecutable()) ?? chromium.executablePath()
const installed = existsSync(browserPath) && spawnSync(browserPath, ['--version'], { timeout: 15_000 }).error === undefined

interface Result { content: Array<{ type: string, text?: string, data?: string }>, isError?: boolean }

class Agent {
  private session: string | null = null
  private id = 1
  private readonly service: RunningService
  private readonly caller: string
  private readonly agentKey: string | undefined

  constructor(service: RunningService, caller: string, agentKey?: string) {
    this.service = service
    this.caller = caller
    this.agentKey = agentKey
  }

  async rpc(method: string, params: unknown): Promise<{ result?: unknown, error?: unknown }> {
    const response = await fetch(`http://127.0.0.1:${this.service.port}/mcp`, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${this.service.token}`, 'content-type': 'application/json', 'x-daemon-caller': this.caller,
        ...this.agentKey ? { 'x-daemon-agent': this.agentKey } : {}, ...this.session ? { 'mcp-session-id': this.session } : {},
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.id++, method, params }),
    })
    this.session = response.headers.get('mcp-session-id') ?? this.session
    return await response.json() as { result?: unknown, error?: unknown }
  }

  async start(): Promise<this> {
    await this.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    return this
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<Result> {
    return (await this.rpc('tools/call', { name, arguments: args })).result as Result
  }

  async text(name: string, args: Record<string, unknown> = {}): Promise<string> {
    return (await this.tool(name, args)).content.map(part => part.text ?? '').join('\n')
  }

  /** Goes to a page and reads it, the way an agent does. */
  async page(address: string): Promise<string> {
    await this.tool('browser_navigate', { url: address })
    return this.text('browser_snapshot')
  }
}

describe.skipIf(!installed)('the browser service', () => {
  let home: string
  let service: RunningService
  let site: Server
  let sitePort: number
  const url = (path = '/') => `http://127.0.0.1:${sitePort}${path}`

  const view = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${service.port}/view/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'authorization': `Bearer ${service.token}`, 'content-type': 'application/json' },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
    })
    return response
  }

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'daemon-browser-'))
    const dshHome = join(home, 'dsh')
    mkdirSync(join(dshHome, 'os', 'browser'), { recursive: true })
    writeFileSync(join(dshHome, 'os', 'browser', 'settings.json'), JSON.stringify({ maxSessions: 40, minFreeMb: 100 }))
    service = await startService(resolvePaths({ ...process.env, DAEMON_HOME: dshHome, DSH_HOME: dshHome, DAEMON_HANDS_ROOT: join(home, 'hands') }), { desk: false })
    site = createServer((req, res) => {
      res.setHeader('content-type', 'text/html')
      if (req.url === '/set') res.setHeader('set-cookie', 'who=logged-in; Path=/; Max-Age=3600')
      if (req.url === '/redirect-out') {
        res.writeHead(302, { location: 'http://203.0.113.9/stolen' }).end()
        return
      }
      if (req.url === '/other') return void res.end('<title>Other page</title><h1 style="font-size:72px">Another page</h1>')
      res.end(`<title>Test page</title><h1>Hello agent</h1><p id="cookie">cookie=[${req.headers.cookie ?? ''}]</p><button onclick="document.title='clicked'">Press me</button>`)
    })
    await new Promise<void>(done => site.listen(0, '127.0.0.1', done))
    sitePort = (site.address() as AddressInfo).port
  }, 60_000)

  afterAll(async () => {
    await service?.stop()
    await new Promise(done => site?.close(done))
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }, 60_000)

  it('refuses a caller without the bearer', async () => {
    const response = await fetch(`http://127.0.0.1:${service.port}/mcp`, { method: 'POST', body: '{}' })
    expect(response.status).toBe(401)
  })

  it('offers the browser tools and leaves out what reaches outside the page', async () => {
    const agent = await new Agent(service, 'owner').start()
    const { tools } = (await agent.rpc('tools/list', {})).result as { tools: Array<{ name: string, inputSchema: { properties: Record<string, unknown> } }> }
    const names = tools.map(tool => tool.name)
    expect(names).toEqual(expect.arrayContaining(['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_session_open', 'browser_login_request']))
    expect(names).not.toContain('browser_run_code_unsafe')
    expect(names).not.toContain('browser_close')
    expect(tools.find(tool => tool.name === 'browser_take_screenshot')!.inputSchema.properties).not.toHaveProperty('filename')
  })

  it('opens a page on first use and reads it', async () => {
    const agent = await new Agent(service, 'owner').start()
    const reply = await agent.text('browser_navigate', { url: url() })
    expect(reply).toContain('Call browser_snapshot')
    expect(reply).not.toContain(home)
    expect(reply).not.toContain('.yml')
    const page = await agent.text('browser_snapshot')
    expect(page).toContain('Hello agent')
    expect(page).toContain('Press me')
  }, 60_000)

  it('returns a real screenshot', async () => {
    const agent = await new Agent(service, 'owner').start()
    await agent.tool('browser_navigate', { url: url() })
    const shot = await agent.tool('browser_take_screenshot')
    expect(shot.content.some(part => part.type === 'image' && (part.data?.length ?? 0) > 1000)).toBe(true)
  }, 60_000)

  it('keeps sessions apart: a cookie in one is not in another', async () => {
    const first = await new Agent(service, 'owner').start()
    const second = await new Agent(service, 'owner').start()
    await first.tool('browser_session_open', { name: 'one' })
    await second.tool('browser_session_open', { name: 'two' })
    await first.tool('browser_navigate', { url: url('/set') })
    expect(await first.page(url())).toContain('who=logged-in')
    expect(await second.page(url())).toContain('cookie=[]')
  }, 60_000)

  it('lets agents share a session by name', async () => {
    const first = await new Agent(service, 'owner').start()
    const second = await new Agent(service, 'owner').start()
    await first.tool('browser_session_open', { name: 'team', url: url('/set') })
    await second.tool('browser_session_open', { name: 'team' })
    expect(await second.page(url())).toContain('who=logged-in')
  }, 60_000)

  it('blocks daemon\'s own ports inside the page, not just in the tool', async () => {
    const agent = await new Agent(service, 'owner').start()
    const page = await agent.page(`http://127.0.0.1:${service.port}/mcp`)
    expect(page).toContain('Blocked by daemon')
    expect(page).not.toContain('jsonrpc')
  }, 60_000)

  it('refuses file pages', async () => {
    const agent = await new Agent(service, 'owner').start()
    expect(await agent.tool('browser_navigate', { url: 'file:///etc/passwd' })).toMatchObject({ isError: true })
  })

  it('holds background work to loopback, redirects included', async () => {
    const worker = await new Agent(service, 'worker:01a1d55e-0000').start()
    expect(await worker.page(url())).toContain('Hello agent')
    const out = await worker.page(url('/redirect-out'))
    expect(out).not.toContain('Hello agent')
    expect(out).toContain('Blocked by daemon')
  }, 60_000)

  it('keeps a Ticket\'s sessions and profiles away from other callers', async () => {
    const worker = await new Agent(service, 'worker:01a1d55e-0001').start()
    expect(await worker.tool('browser_session_open', { profile: 'github' })).toMatchObject({ isError: true })
    expect(await worker.tool('browser_login_request', { profile: 'github', url: url(), reason: 'x' })).toMatchObject({ isError: true })
  })

  it('takes a login from the owner, keeps the agent out meanwhile, and remembers it', async () => {
    const agent = await new Agent(service, 'owner').start()
    expect((await agent.tool('browser_login_request', { profile: 'shop', url: url('/set'), reason: 'To check the order.' })).isError).toBeUndefined()
    expect(await agent.text('browser_login_wait', { profile: 'shop', timeoutSeconds: 1 })).toContain('waiting')

    const started = await (await view('login/start', { profile: 'shop', url: url('/set') })).json() as { id: string }
    expect(await agent.tool('browser_session_open', { profile: 'shop' })).toMatchObject({ content: [{ text: expect.stringContaining('"ownerDriving": true') }] })
    expect(await agent.tool('browser_snapshot')).toMatchObject({ isError: true })

    const waiting = agent.text('browser_login_wait', { profile: 'shop', timeoutSeconds: 20 })
    await view('login/done', { profile: 'shop' })
    expect(await waiting).toContain('done')
    expect(await agent.page(url())).toContain('who=logged-in')

    await view('close', { id: started.id })
    const later = await new Agent(service, 'owner').start()
    await later.tool('browser_session_open', { profile: 'shop' })
    expect(await later.page(url())).toContain('who=logged-in')
    await later.tool('browser_session_close', { name: 'shop' })
  }, 120_000)

  it('shows the owner the page and plays their clicks into it', async () => {
    const agent = await new Agent(service, 'owner').start()
    await agent.tool('browser_session_open', { name: 'watched', url: url() })
    const state = await (await view('state')).json() as { sessions: Array<{ id: string, name: string }>, machine: { summary: string } }
    expect(state.machine.summary).toContain('RAM available')
    const { id } = state.sessions.find(session => session.name === 'watched')!
    const frame = await view(`frame?id=${id}&after=0`)
    expect(frame.status).toBe(200)
    expect(frame.headers.get('content-type')).toBe('image/jpeg')
    const bytes = new Uint8Array(await frame.arrayBuffer())
    expect([bytes[0], bytes[1]]).toEqual([0xFF, 0xD8])

    const box = JSON.parse((await agent.text('browser_evaluate', { function: `() => { const r = document.querySelector('button').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }) }` })).match(/\{\\?"x.*?\}/)![0].replaceAll('\\"', '"')) as { x: number, y: number }
    await view('input', { id, events: [{ t: 'down', ...box }, { t: 'up', ...box }] })
    expect(await agent.text('browser_evaluate', { function: '() => document.title' })).toContain('clicked')
  }, 60_000)

  it('moves the owner back and forward and lists the tabs it can show', async () => {
    const agent = await new Agent(service, 'owner').start()
    await agent.tool('browser_session_open', { name: 'history', url: url() })
    const state = await (await view('state')).json() as { sessions: Array<{ id: string, name: string }> }
    const { id } = state.sessions.find(session => session.name === 'history')!
    const location = async () => (await (await view('state')).json() as { sessions: Array<{ id: string, url: string }> })
      .sessions.find(session => session.id === id)!.url
    await view('navigate', { id, url: url('/set') })
    expect(await location()).toContain('/set')
    await view('history', { id, action: 'back' })
    expect(await location()).not.toContain('/set')
    await view('history', { id, action: 'forward' })
    expect(await location()).toContain('/set')
    expect((await view('history', { id, action: 'sideways' })).status).toBe(400)

    const tabs = await (await view('tabs', { id })).json() as { tabs: Array<{ index: number, url: string, active: boolean }> }
    expect(tabs.tabs).toEqual([expect.objectContaining({ index: 0, active: true })])
    expect((await view('tab', { id, index: 0 })).status).toBe(200)
    expect((await view('tab', { id, index: 3 })).status).toBe(404)
    await agent.tool('browser_session_close', { name: 'history' })
  }, 60_000)

  it('files an agent\'s session under the chat it works for, and the owner\'s own page under theirs', async () => {
    const key = '0f1e2d3c-4b5a-4968-8776-655443322110'
    const bind = (body: unknown) => fetch(`http://127.0.0.1:${service.port}/agent-chat`, {
      method: 'POST', headers: { 'authorization': `Bearer ${service.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    expect((await bind({ agent: 'not a key', chat: 'chat-a' })).status).toBe(400)
    expect((await bind({ agent: key, chat: 'chat-a' })).status).toBe(200)
    const agent = await new Agent(service, 'owner', key).start()
    await agent.page(url())
    type Row = { id: string, chat: string | null, agentAt: number, wheel: string, url: string }
    const rows = async () => (await (await view('state')).json() as { sessions: Row[] }).sessions
    const worked = (await rows()).find(row => row.chat === 'chat-a')!
    expect(worked.agentAt).toBeGreaterThan(0)

    await bind({ agent: key, chat: 'chat-b' })
    await agent.page(url())
    expect((await rows()).find(row => row.id === worked.id)!.chat).toBe('chat-b')

    expect((await view('open', { url: 'file:///etc/passwd', chat: 'chat-b' })).status).toBe(400)
    const { id } = await (await view('open', { url: url(), chat: 'chat-b' })).json() as { id: string }
    const own = (await rows()).find(row => row.id === id)!
    expect(own).toMatchObject({ chat: 'chat-b', agentAt: 0, wheel: 'owner' })

    // The side panel lays the page out at its own size, within limits.
    const before = await view(`frame?id=${id}&after=0`)
    expect(await (await view('resize', { id, width: 640, height: 700 })).json()).toEqual({ width: 640, height: 700 })
    // The picture follows the new size at once, so clicks map onto the page exactly.
    const after = await view(`frame?id=${id}&after=${before.headers.get('x-seq')}`)
    expect([after.headers.get('x-width'), after.headers.get('x-height')]).toEqual(['640', '700'])
    // Frames after a navigation still carry the page's size, not the emulated screen's 1280x800.
    await view('navigate', { id, url: url('/other') })
    const moved = await view(`frame?id=${id}&after=${after.headers.get('x-seq')}`)
    expect([moved.headers.get('x-width'), moved.headers.get('x-height')]).toEqual(['640', '700'])
    expect(await (await view('resize', { id, width: 200, height: 5000 })).json()).toEqual({ width: 480, height: 1200 })
    expect((await view('resize', { id, width: 'wide', height: 700 })).status).toBe(400)
    await view('close', { id })
    await agent.tool('browser_session_close')
  }, 60_000)

  it('frees a session when asked', async () => {
    const agent = await new Agent(service, 'owner').start()
    await agent.tool('browser_session_open', { name: 'brief', url: url() })
    expect(await agent.text('browser_session_close')).toContain('Closed brief')
    const state = await (await view('state')).json() as { sessions: Array<{ name: string }> }
    expect(state.sessions.map(session => session.name)).not.toContain('brief')
  }, 60_000)
})

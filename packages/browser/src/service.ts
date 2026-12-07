import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type DaemonPaths, handsPaths } from '@daemon/contract'
import { readMachine, summary } from '@daemon/resources'
import { fileAudit } from './audit.ts'
import { planLaunch } from './chromium.ts'
import { DESK, Desk, FRAME_RATES, MODES, deskAvailable } from './desk.ts'
import { McpEndpoint, listPlaywrightTools, openableUrl, readJson } from './mcp.ts'
import { browserPaths } from './paths.ts'
import { BrowserRefused, type Caller, DESK_PROFILE, Sessions } from './sessions.ts'
import { loadSettings } from './settings.ts'
import { connectCloudChrome, fitCloudChrome, readCloudChrome } from './cloud-chrome.ts'
import { MachineChoice } from './machine-choice.ts'
import { serverFeatures } from './server-features.ts'
import { chromeShare, readAllowed } from '@daemon/site-link/chrome'
import { ChromeUnavailable, connectHereChrome, connectSiteChrome, ownerComputers } from './site-chrome.ts'
import { type Connect, YourChrome } from './your-chrome.ts'
import type { InputEvent } from './view.ts'

/**
 * The browser service: one loopback HTTP server, reached only with its bearer. `/mcp` serves agents;
 * `/view/*` serves the owner's Browser page through the app, which has already checked who is asking.
 */

const REAP_EVERY_MS = 60_000
const TICKET_ID = /^[0-9a-f-]{8,64}$/

export interface RunningService {
  readonly port: number
  readonly token: string
  stop(): Promise<void>
}

/** Who is calling, from the header the host and the model broker set. */
export function callerFrom(header: string | undefined, paths: Pick<DaemonPaths, 'osHome' | 'dshHome' | 'receivedDir' | 'handsRoot'>): Caller | null {
  if (header === 'owner') {
    return { kind: 'owner', scope: 'owner', uploadRoots: [join(paths.osHome, 'desk'), paths.receivedDir, join(paths.dshHome, 'attachments')] }
  }
  const ticket = /^worker:(.+)$/.exec(header ?? '')?.[1]
  if (ticket === undefined || !TICKET_ID.test(ticket)) return null
  return { kind: 'worker', scope: `ticket:${ticket}`, uploadRoots: [join(handsPaths(paths.handsRoot).ticketsDir, ticket, 'work')] }
}

function sameToken(given: string | undefined, token: string): boolean {
  const a = Buffer.from(given ?? '')
  const b = Buffer.from(`Bearer ${token}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

/**
 * `connectChrome` and `linked` stand in for the linked computers in tests; `desk: false` keeps tests
 * off the live display.
 */
export async function startService(paths: DaemonPaths, options: { connectChrome?: Connect, linked?: MachineChoice['machines'], desk?: boolean } = {}): Promise<RunningService> {
  const browser = browserPaths(paths.osHome)
  mkdirSync(browser.dir, { recursive: true, mode: 0o700 })
  process.env.TMPDIR = browser.tmpDir
  mkdirSync(browser.tmpDir, { recursive: true })
  const settings = loadSettings(browser.settingsFile)
  const token = randomBytes(32).toString('hex')
  let ownPort = 0
  const desk = options.desk !== false && deskAvailable() ? new Desk(join(browser.tmpDir, 'desk')) : undefined
  const sessions = new Sessions({
    ...desk === undefined ? {} : { desk },
    paths: browser,
    settings,
    plan: () => planLaunch(browser),
    read: () => readMachine(browser.dir),
    audit: fileAudit(browser.auditFile),
    blockedPorts: () => [...settings.blockedPorts, ownPort],
  })
  const owner = callerFrom('owner', paths)!
  // The cloud Chrome is whatever cloud-chrome/install.sh last wrote; read each time, so installing it needs no restart.
  const cloud = () => readCloudChrome(browser.cloudFile)
  const machines = new MachineChoice({ file: browser.chatMachinesFile, linked: options.linked ?? (() => ownerComputers(paths, () => readAllowed(paths) !== null)), fixed: settings.chromeSite })
  // Chrome on this computer itself (daemon installed on the owner's PC): one share, so the laptop browser it starts stays known.
  const here = chromeShare(paths)
  const connect: Connect = async (request) => {
    if (request.which !== 'cloud') {
      const site = request.site ?? await machines.pick(null)
      const wire = { which: request.which, caller: request.caller }
      const computer = (await machines.machines().catch(() => [])).find(m => m.name === site)
      return computer?.here === true ? connectHereChrome(here, wire, site) : connectSiteChrome({ paths, site }, wire)
    }
    const found = cloud()
    if (found === null) throw new ChromeUnavailable('This server has no cloud Chrome.', true)
    return connectCloudChrome(found)
  }
  const chrome = new YourChrome({ connect: options.connectChrome ?? connect, outputDir: browser.outputDir })
  const mcp = new McpEndpoint({
    chrome,
    machines,
    cloud: () => options.connectChrome === undefined && cloud() !== null,
    sessions,
    callerOf: header => callerFrom(header, paths),
    listBrowserTools: () => listPlaywrightTools(browser.outputDir),
    read: () => readMachine(browser.dir),
  })

  /** The cloud Chrome as the side panel shows it: where neko's client is, its sign-in, and the last agent work there. */
  const cloudState = () => {
    const found = options.connectChrome === undefined ? cloud() : null
    if (found === null) return null
    const work = mcp.cloudActivity()
    return { path: found.path, password: found.password, chat: work.chat, agentAt: work.at }
  }

  /**
   * Chrome on the owner's computers for the setup page: every linked computer, and in words the
   * state of its own Chrome and laptop browser; `machine` is the one shown (asked for, else the first).
   */
  const computerState = async (asked: string | null) => {
    const linked = await machines.machines().catch(() => [])
    // A computer asked for by name and not available is not swapped for another.
    const machine = asked === null ? linked[0]?.name ?? null : linked.some(m => m.name === asked) ? asked : null
    return {
      machine,
      machines: linked.map(m => ({ name: m.name, platform: m.platform, here: m.here === true, ...chrome.status(m.name) })),
      // This computer, for the page: whether Chrome is shared here, and whether it looks like a desktop the owner sits at.
      here: { shared: readAllowed(paths) !== null, desktop: process.platform !== 'linux' || process.env.DISPLAY !== undefined || process.env.WAYLAND_DISPLAY !== undefined, platform: process.platform },
      server: serverFeatures(paths, { cloudChrome: options.connectChrome === undefined && cloud() !== null, desk: desk !== undefined }),
      ...chrome.status(machine),
    }
  }

  /** The in-app browser: whether this machine has one, whether it runs, and what noVNC needs to show it. */
  const deskState = () => {
    const open = sessions.list().find(s => s.profile === DESK_PROFILE)
    return {
      available: desk !== undefined, running: open !== undefined && desk?.password != null, password: open === undefined ? null : desk?.password ?? null,
      chat: open?.chat ?? null, agentAt: open?.agentAt ?? 0, width: DESK.width, height: DESK.height,
      fps: desk?.fps ?? null, frameRates: FRAME_RATES, modes: MODES,
      cloud: cloudState(),
    }
  }

  const view = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://service')
    if (req.method === 'GET' && path === 'state') {
      const reading = await readMachine(browser.dir)
      return void send(res, 200, {
        machine: { summary: summary(reading), reading },
        isolation: await sessions.isolation(),
        sessions: sessions.list().map(s => ({
          id: s.id, name: s.name, scope: s.scope, profile: s.profile, wheel: s.wheel, url: s.view.location().url,
          openedAt: s.openedAt, lastUsed: s.lastUsed, chat: s.chat, agentAt: s.agentAt,
        })),
        profiles: sessions.profiles(),
        logins: sessions.loginRequests(),
        desk: deskState(),
      })
    }
    if (req.method === 'GET' && path === 'frame') {
      const session = sessions.byId(url.searchParams.get('id') ?? '')
      if (!session) return void send(res, 404, { error: 'That session is closed.' })
      session.lastUsed = Date.now()
      const stop = new AbortController()
      res.once('close', () => stop.abort())
      const frame = await session.view.next(Number(url.searchParams.get('after')) || 0, stop.signal)
      if (frame === null) return void res.writeHead(204).end()
      return void res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-seq': String(frame.seq), 'x-width': String(frame.width), 'x-height': String(frame.height) }).end(frame.data)
    }
    if (req.method === 'GET' && path === 'computer') return void send(res, 200, await computerState(url.searchParams.get('machine')))
    if (req.method === 'GET' && path === 'chat-machine') return void send(res, 200, { machine: machines.of(url.searchParams.get('chat') ?? '') })
    if (req.method === 'GET' && path === 'desk') return void send(res, 200, deskState())
    if (req.method !== 'POST') return void send(res, 404, { error: 'not found' })
    const body = (await readJson(req) ?? {}) as Record<string, unknown>
    if (path === 'desk/open') {
      // The owner opens the in-app browser from a chat's side panel, at an address or where it was.
      if (desk === undefined) return void send(res, 409, { error: 'This server has no display for the in-app browser.' })
      const chat = typeof body.chat === 'string' && body.chat !== '' && body.chat.length <= 128 ? body.chat : undefined
      const session = await sessions.openDesk(owner, chat)
      if (chat !== undefined) session.chat = chat
      const target = typeof body.url === 'string' ? body.url : ''
      if (target !== '' && openableUrl(target)) await session.view.navigate(target)
      return void send(res, 200, deskState())
    }
    if (path === 'desk/fit') {
      // The panel's screen changed size (noVNC asked Xvnc to match it, or a fixed mode was set).
      const [width, height] = [Number(body.width), Number(body.height)]
      if (!Number.isFinite(width) || !Number.isFinite(height)) return void send(res, 400, { error: 'width and height are numbers.' })
      if (body.cloud === true) {
        // The cloud Chrome's panel: its screen becomes the panel's device pixels.
        const found = options.connectChrome === undefined ? cloud() : null
        if (found === null) return void send(res, 409, { error: 'This server has no cloud Chrome.' })
        const [dpr, rate] = [Number(body.dpr), Number(body.rate)]
        const view = { width, height, dpr: Number.isFinite(dpr) ? dpr : 1, touch: body.touch === true, ...Number.isFinite(rate) ? { rate } : {} }
        return void send(res, 200, { screen: await fitCloudChrome(found, view) })
      }
      return void send(res, 200, { fitted: await sessions.fitDesk(width, height) })
    }
    if (path === 'desk/display') {
      if (desk === undefined) return void send(res, 409, { error: 'This server has no display for the in-app browser.' })
      // 'fit' hands the screen size back to the viewer; a fixed mode stays across restarts.
      if (body.mode === 'fit') desk.mode = null
      const fps = FRAME_RATES.find(f => f === body.fps)
      const restart = fps !== undefined && fps !== desk.fps
      const mode = MODES.find(m => m === body.mode) ?? (restart ? desk.mode ?? undefined : undefined)
      if (restart) {
        // Xvnc's frame rate is set at start: reopen the in-app browser where it was.
        desk.fps = fps
        const open = sessions.list().find(s => s.profile === DESK_PROFILE)
        if (open !== undefined) {
          const { url } = open.view.location()
          const chat = open.chat ?? undefined
          await sessions.close(open.id)
          const again = await sessions.openDesk(owner, chat)
          if (openableUrl(url)) await again.view.navigate(url)
        }
      }
      if (mode !== undefined && desk.running) {
        await desk.setMode(mode)
        const [width, height] = mode.split('x').map(Number) as [number, number]
        await sessions.fitDesk(width, height)
      }
      return void send(res, 200, deskState())
    }
    if (path === 'computer/check') {
      // The owner pressed Connect on the setup page: try now, keep the connection for their agents.
      const which = body.which === 'local' ? 'local' : 'own'
      const site = typeof body.machine === 'string' && body.machine !== '' ? body.machine : null
      const state = await computerState(site)
      if (state.machine === null) return void send(res, 200, { ...state, [which]: site === null
        ? 'not available: no computer is linked, and Chrome is not shared on this one (chrome on).'
        : `not available: ${site} is not linked right now, or, if daemon runs on it, its Chrome is not shared yet (chrome on).` })
      await chrome.attach(which, 'owner', true, state.machine).then(target => chrome.release(target), () => {})
      return void send(res, 200, await computerState(state.machine))
    }
    if (path === 'chat-machine') {
      // The owner picked a computer for one chat (the + menu): its agents work there from now on.
      const chat = typeof body.chat === 'string' && body.chat !== '' && body.chat.length <= 128 ? body.chat : null
      if (chat === null) return void send(res, 400, { error: 'chat is needed.' })
      const machine = typeof body.machine === 'string' && body.machine !== '' ? body.machine : null
      if (machine !== null && !(await machines.machines().catch(() => [])).some(m => m.name === machine)) return void send(res, 409, { error: `${machine} is not linked right now.` })
      machines.set(chat, machine)
      return void send(res, 200, { machine })
    }
    const id = typeof body.id === 'string' ? body.id : ''
    const profile = typeof body.profile === 'string' ? body.profile : ''
    const target = typeof body.url === 'string' ? body.url : ''
    switch (path) {
      case 'input': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        await session.view.input(Array.isArray(body.events) ? body.events as InputEvent[] : [])
        session.lastUsed = Date.now()
        return void send(res, 200, { ok: true })
      }
      case 'navigate': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        if (!openableUrl(target)) return void send(res, 400, { error: 'Only http and https pages can be opened.' })
        await session.view.navigate(target)
        return void send(res, 200, { ok: true })
      }
      case 'history': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        const action = body.action
        if (action !== 'back' && action !== 'forward' && action !== 'reload') return void send(res, 400, { error: 'Unknown history action.' })
        await session.view.history(action)
        return void send(res, 200, { ok: true })
      }
      case 'resize': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        const [width, height] = [Number(body.width), Number(body.height)]
        if (!Number.isFinite(width) || !Number.isFinite(height)) return void send(res, 400, { error: 'width and height are numbers.' })
        return void send(res, 200, await session.view.fit(width, height, body.force === true))
      }
      case 'tabs': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        return void send(res, 200, { tabs: await session.view.tabs() })
      }
      case 'tab': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        const index = typeof body.index === 'number' ? body.index : -1
        if (!session.view.choose(index)) return void send(res, 404, { error: 'That tab has closed.' })
        return void send(res, 200, { ok: true })
      }
      case 'wheel': {
        const session = sessions.byId(id)
        if (!session) return void send(res, 404, { error: 'That session is closed.' })
        session.wheel = body.who === 'owner' ? 'owner' : 'agent'
        return void send(res, 200, { wheel: session.wheel })
      }
      case 'open': {
        // The owner's own browsing from a chat's side panel: a fresh session they drive, filed under that chat.
        if (!openableUrl(target)) return void send(res, 400, { error: 'Enter an http or https address.' })
        const chat = typeof body.chat === 'string' && body.chat !== '' && body.chat.length <= 128 ? body.chat : undefined
        const session = await sessions.open({ caller: owner, name: `owner-${randomBytes(4).toString('hex')}`, url: target, wheel: 'owner', ...chat === undefined ? {} : { chat } })
        return void send(res, 200, { id: session.id })
      }
      case 'close':
        return void send(res, 200, { closed: await sessions.close(id) })
      case 'login/start': {
        if (!openableUrl(target)) return void send(res, 400, { error: 'Enter the address of the sign-in page.' })
        const session = await sessions.startLogin(owner, profile, target)
        return void send(res, 200, { id: session.id })
      }
      case 'login/done':
        sessions.finishLogin(profile, 'done')
        return void send(res, 200, { ok: true })
      case 'login/decline':
        sessions.finishLogin(profile, 'declined')
        return void send(res, 200, { ok: true })
      case 'profile/delete':
        await sessions.deleteProfile(profile)
        return void send(res, 200, { ok: true })
      default:
        return void send(res, 404, { error: 'not found' })
    }
  }

  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://service').pathname
    const work = async () => {
      if (!sameToken(req.headers.authorization, token)) return void res.writeHead(401).end()
      if (path === '/mcp') return await mcp.handle(req, res)
      if (path === '/agent-chat' && req.method === 'POST') {
        const body = (await readJson(req) ?? {}) as Record<string, unknown>
        const bound = typeof body.agent === 'string' && typeof body.chat === 'string' && mcp.bindChat(body.agent, body.chat)
        return void send(res, bound ? 200 : 400, { bound })
      }
      if (path.startsWith('/view/')) return await view(req, res, path.slice('/view/'.length))
      res.writeHead(404).end()
    }
    work().catch((error: unknown) => {
      if (res.headersSent) return void res.destroy()
      send(res, error instanceof BrowserRefused ? 409 : 500, { error: error instanceof Error ? error.message : String(error) })
    })
  })
  await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done))
  ownPort = (server.address() as AddressInfo).port

  const pending = `${browser.endpointFile}.tmp`
  writeFileSync(pending, JSON.stringify({ port: ownPort, token, pid: process.pid }), { mode: 0o600 })
  chmodSync(pending, 0o600)
  renameSync(pending, browser.endpointFile)

  const reaper = setInterval(() => void sessions.reap().catch(() => {}), REAP_EVERY_MS)
  reaper.unref()

  return {
    port: ownPort,
    token,
    stop: async () => {
      clearInterval(reaper)
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
      await chrome.closeAll()
      await sessions.closeAll()
    },
  }
}

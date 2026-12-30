import { createServer } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { chromiumEnv, confinedScript } from '../src/chromium.ts'
import { insideRoots, openableUrl, refusal, tidyResult } from '../src/mcp.ts'
import { type FilterProxy, parseAuthority, startProxy } from '../src/proxy.ts'
import { type Reach, decide, hostMatches, ipClass } from '../src/reach.ts'
import { callerFrom } from '../src/service.ts'
import { BrowserRefused, type Caller, Sessions } from '../src/sessions.ts'
import { DEFAULT_SETTINGS, parseSettings } from '../src/settings.ts'
import { browserPaths } from '../src/paths.ts'
import type { MachineReading } from '@daemon/resources'

const open: Reach = { kind: 'open' }
const limited: Reach = { kind: 'limited', hosts: ['docs.example.com', '*.allowed.dev'] }

describe('which addresses count as what', () => {
  it.each([
    ['127.0.0.1', 'loopback'], ['127.9.9.9', 'loopback'], ['::1', 'loopback'],
    ['10.1.2.3', 'private'], ['172.16.0.1', 'private'], ['192.168.1.1', 'private'], ['169.254.169.254', 'private'], ['100.64.0.1', 'private'], ['fd00::1', 'private'], ['fe80::1', 'private'],
    ['8.8.8.8', 'public'], ['2606:4700:4700::1111', 'public'], ['172.32.0.1', 'public'],
  ])('%s is %s', (ip, kind) => {
    expect(ipClass(ip)).toBe(kind)
  })

  it('sees through an IPv4 address written as IPv6', () => {
    expect(ipClass('::ffff:127.0.0.1')).toBe('loopback')
    expect(ipClass('::ffff:169.254.169.254')).toBe('private')
  })
})

describe('where a session may connect', () => {
  const blocked = [3090]

  it('lets the owner\'s agents reach the public web and local dev servers', () => {
    expect(decide(open, { host: 'example.com', ip: '93.184.216.34', port: 443 }, blocked).ok).toBe(true)
    expect(decide(open, { host: 'localhost', ip: '127.0.0.1', port: 5173 }, blocked).ok).toBe(true)
  })

  it('keeps every session off daemon\'s own ports and private networks', () => {
    for (const reach of [open, limited]) {
      expect(decide(reach, { host: 'localhost', ip: '127.0.0.1', port: 3090 }, blocked)).toMatchObject({ ok: false, reason: expect.stringContaining('daemon') })
      expect(decide(reach, { host: 'metadata', ip: '169.254.169.254', port: 80 }, blocked)).toMatchObject({ ok: false, reason: expect.stringContaining('private') })
    }
  })

  it('a name pointing at a private address is judged by the address', () => {
    expect(decide(open, { host: 'rebind.example.com', ip: '10.0.0.5', port: 443 }, blocked).ok).toBe(false)
  })

  it('limits background work to loopback and the listed hosts', () => {
    expect(decide(limited, { host: 'localhost', ip: '127.0.0.1', port: 3000 }, blocked).ok).toBe(true)
    expect(decide(limited, { host: 'docs.example.com', ip: '93.184.216.34', port: 443 }, blocked).ok).toBe(true)
    expect(decide(limited, { host: 'a.allowed.dev', ip: '93.184.216.34', port: 443 }, blocked).ok).toBe(true)
    expect(decide(limited, { host: 'evil.example.net', ip: '93.184.216.34', port: 443 }, blocked).ok).toBe(false)
  })

  it('matches host patterns exactly', () => {
    expect(hostMatches(['*.a.com'], 'a.com')).toBe(true)
    expect(hostMatches(['*.a.com'], 'x.y.a.com')).toBe(true)
    expect(hostMatches(['*.a.com'], 'bada.com')).toBe(false)
    expect(hostMatches(['a.com'], 'A.COM.')).toBe(true)
    expect(hostMatches(['*'], 'anything.org')).toBe(true)
    expect(hostMatches([], 'a.com')).toBe(false)
  })
})

describe('the filter proxy', () => {
  const closers: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    await Promise.all(closers.splice(0).map(close => close()))
  })

  async function site(): Promise<number> {
    const server = createServer((_req, res) => res.end('hello from the site'))
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    closers.push(() => new Promise(done => server.close(done)))
    return (server.address() as AddressInfo).port
  }

  async function proxy(blockedPorts: number[], onBlocked?: (host: string, port: number, reason: string) => void): Promise<FilterProxy> {
    const running = await startProxy({ reach: { kind: 'limited', hosts: [] }, blockedPorts: () => blockedPorts, ...onBlocked ? { onBlocked } : {} })
    closers.push(() => running.close())
    return running
  }

  const rawRequest = (port: number, text: string) => new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text))
    let answer = ''
    socket.on('data', (chunk) => {
      answer += chunk.toString()
      if (answer.includes('hello from the site') || answer.includes('Blocked by daemon')) {
        socket.destroy()
        resolve(answer)
      }
    })
    socket.on('error', reject)
    socket.on('end', () => resolve(answer))
  })

  it('forwards plain http to an allowed address', async () => {
    const target = await site()
    const { port } = await proxy([])
    const answer = await rawRequest(port, `GET http://127.0.0.1:${target}/ HTTP/1.1\r\nhost: 127.0.0.1:${target}\r\nconnection: close\r\n\r\n`)
    expect(answer).toContain('hello from the site')
  })

  it('tunnels to an allowed address', async () => {
    const target = await site()
    const { port } = await proxy([])
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => socket.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nhost: x\r\n\r\n`))
      let text = ''
      let sent = false
      socket.on('data', (chunk) => {
        text += chunk.toString()
        if (!sent && text.includes('200 Connection Established')) {
          sent = true
          socket.write('GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n')
        }
        if (text.includes('hello from the site')) {
          socket.destroy()
          resolve(text)
        }
      })
      socket.on('error', reject)
    })
    expect(answer).toContain('hello from the site')
  })

  it('refuses a blocked port on both paths and records why', async () => {
    const target = await site()
    const blocked: string[] = []
    const { port } = await proxy([target], (_host, _port, reason) => blocked.push(reason))
    expect(await rawRequest(port, `GET http://127.0.0.1:${target}/ HTTP/1.1\r\nhost: x\r\n\r\n`)).toContain('403')
    expect(await rawRequest(port, `CONNECT 127.0.0.1:${target} HTTP/1.1\r\nhost: x\r\n\r\n`)).toContain('403')
    expect(blocked).toHaveLength(2)
    expect(blocked[0]).toContain('daemon')
  })

  it('reads host and port, IPv6 included', () => {
    expect(parseAuthority('example.com:443')).toEqual({ host: 'example.com', port: 443 })
    expect(parseAuthority('[::1]:8080')).toEqual({ host: '[::1]', port: 8080 })
    expect(parseAuthority('example.com')).toBeNull()
    expect(parseAuthority('example.com:99999')).toBeNull()
  })
})

describe('what an agent\'s call may do', () => {
  const worker: Caller = { kind: 'worker', scope: 'ticket:abc', uploadRoots: ['/work/abc'] }

  it('opens web pages only', () => {
    expect(openableUrl('https://example.com/a')).toBe(true)
    expect(openableUrl('http://localhost:3000')).toBe(true)
    expect(openableUrl('about:blank')).toBe(true)
    expect(openableUrl('example.com')).toBe(true)
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'view-source:https://a.com', 'javascript:alert(1)', 'data:text/html,hi']) expect(openableUrl(url), url).toBe(false)
  })

  it('refuses file pages through navigate and through a new tab', () => {
    expect(refusal('browser_navigate', { url: 'file:///etc/passwd' }, worker)).toContain('http')
    expect(refusal('browser_tabs', { action: 'new', url: 'file:///etc/passwd' }, worker)).toContain('http')
    expect(refusal('browser_navigate', { url: 'https://example.com' }, worker)).toBeNull()
  })

  it('uploads only from the caller\'s own folder', () => {
    expect(insideRoots('/work/abc/a.png', ['/work/abc'])).toBe(true)
    expect(insideRoots('/work/abc/../secret', ['/work/abc'])).toBe(false)
    expect(insideRoots('/work/abc', ['/work/abc'])).toBe(false)
    expect(refusal('browser_file_upload', { paths: ['/work/abc/a.png'] }, worker)).toBeNull()
    expect(refusal('browser_file_upload', { paths: ['/work/abc/a.png', '/home/me/.dsh/.credentials.yaml'] }, worker)).toContain('cannot be uploaded')
    expect(refusal('browser_file_upload', {}, worker)).toBeNull()
  })
})

describe('what comes back from Playwright', () => {
  const tidy = (text: string) => (tidyResult({ content: [{ type: 'text', text }] }).content[0] as { text: string }).text

  it('swaps a saved-snapshot link for what to do next', () => {
    const out = tidy('### Page\n- Page URL: http://a.test/\n### Snapshot\n- [Snapshot](../../tmp/x/output/page-1.yml)')
    expect(out).toBe('### Page\n- Page URL: http://a.test/\n### Snapshot\nCall browser_snapshot to read this page.')
  })

  it('drops links to files on this machine, and keeps page text', () => {
    expect(tidy('### Result\n- [Screenshot of viewport](../output/shot.png)\n- New console entries: ../output/console.log\nkept')).toBe('### Result\n\nkept')
    expect(tidy('- link: [Docs](https://example.com/guide.pdf)')).toBe('- link: [Docs](https://example.com/guide.pdf)')
  })

  it('leaves images alone', () => {
    const image = { type: 'image', data: 'abc', mimeType: 'image/png' }
    expect(tidyResult({ content: [image] }).content[0]).toEqual(image)
  })
})

describe('who is calling', () => {
  const paths = { osHome: '/d/os', dshHome: '/d', receivedDir: '/d/os/received', handsRoot: '/hands' }

  it('tells the owner\'s agents from a Ticket\'s worker', () => {
    expect(callerFrom('owner', paths)).toMatchObject({ kind: 'owner', scope: 'owner' })
    const worker = callerFrom('worker:01a1d55e-aaaa', paths)
    expect(worker).toMatchObject({ kind: 'worker', scope: 'ticket:01a1d55e-aaaa' })
    expect(worker?.uploadRoots[0]?.replaceAll('\\', '/')).toBe('/hands/tickets/01a1d55e-aaaa/work')
  })

  it('accepts nobody else', () => {
    for (const header of [undefined, '', 'admin', 'worker:', 'worker:../../etc']) expect(callerFrom(header, paths), String(header)).toBeNull()
  })
})

describe('room for a session', () => {
  const reading = (availableMb: number): MachineReading => ({
    at: '', platform: 'linux', arch: 'x64', disk: null, gpus: [],
    memory: { totalMb: 8192, availableMb, swapFreeMb: 0, limitedBy: 'machine' },
    cpu: { cores: 2, model: 'test', busyPct: 10, loadPerCore: 0.1 },
  })
  const sessions = (availableMb: number) => new Sessions({
    paths: browserPaths('/nowhere'),
    settings: DEFAULT_SETTINGS,
    plan: () => Promise.reject(new Error('must not launch')),
    read: async () => reading(availableMb),
    audit: () => {},
    blockedPorts: () => [],
  })
  const owner: Caller = { kind: 'owner', scope: 'owner', uploadRoots: [] }

  it('refuses before starting Chromium when the machine cannot spare the memory, and says what it read', async () => {
    const refused = sessions(700).open({ caller: owner, name: 'one' })
    await expect(refused).rejects.toBeInstanceOf(BrowserRefused)
    await expect(refused).rejects.toThrow('0.7 GB of 8.0 GB RAM available')
  })

  it('reserves the last slot once across concurrent opens and releases it on failed launch', async () => {
    const pool = new Sessions({
      paths: browserPaths('/nowhere'), settings: { ...DEFAULT_SETTINGS, maxSessions: 1 },
      read: async () => reading(4000), audit: () => {}, blockedPorts: () => [],
      plan: async () => { throw new Error('launch failed') },
    })
    const open = (name: string) => pool.open({ caller: owner, name }).catch(error => error)
    const [a, b, duplicate] = await Promise.all([open('one'), open('two'), open('one')])
    expect(a.message).toBe('launch failed')
    expect(b).toBeInstanceOf(BrowserRefused)
    expect(duplicate).toBe(a)
    expect((await open('two')).message).toBe('launch failed')
  })

  it('goes on to launch when there is room', async () => {
    await expect(sessions(4000).open({ caller: owner, name: 'one' })).rejects.toThrow('must not launch')
  })

  it('keeps a worker out of logged-in profiles, whatever the machine has', async () => {
    const worker: Caller = { kind: 'worker', scope: 'ticket:a', uploadRoots: [] }
    await expect(sessions(4000).open({ caller: worker, name: 'x', profile: 'github' })).rejects.toThrow('may not use the logged-in profile')
  })

  it('rejects names that could escape their folder', async () => {
    await expect(sessions(4000).open({ caller: owner, name: 'x', profile: '../../etc' })).rejects.toBeInstanceOf(BrowserRefused)
    await expect(sessions(4000).open({ caller: owner, name: '../up' })).rejects.toBeInstanceOf(BrowserRefused)
  })
})

describe('settings', () => {
  it('fall back to safe defaults and can only add blocked ports', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS)
    const parsed = parseSettings({ maxSessions: 'many', workerHosts: ['a.com'], blockedPorts: [9999] })
    expect(parsed.maxSessions).toBe(DEFAULT_SETTINGS.maxSessions)
    expect(parsed.workerHosts).toEqual(['a.com'])
    expect(parsed.blockedPorts).toEqual(expect.arrayContaining([3090, 9999]))
  })

  it('run the shared browser lean unless the owner turns it off', () => {
    expect(parseSettings({}).lean).toBe(true)
    expect(parseSettings({ lean: false }).lean).toBe(false)
    expect(parseSettings({ lean: 'no' }).lean).toBe(true)
  })
})

describe('confining Chromium', () => {
  it('starts Chromium without daemon\'s settings or anything secret in its environment', () => {
    const env = chromiumEnv({ homeDir: '/b/home', tmpDir: '/b/tmp' }, { PATH: '/usr/bin', SystemRoot: 'C:\\Windows', HOME: '/root', DAEMON_HOME: '/d', DSH_HOME: '/d', GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'x', MY_SECRET: 'x' })
    expect(env).toMatchObject({ PATH: '/usr/bin', SystemRoot: 'C:\\Windows', HOME: '/b/home', TMPDIR: '/b/tmp' })
    for (const name of ['DAEMON_HOME', 'DSH_HOME', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'MY_SECRET']) expect(env, name).not.toHaveProperty(name)
  })

  it('grants system files read-only and only the named folders for writing', () => {
    const script = confinedScript('/bin/landlock-run', '/cache/chromium-1/chrome-linux64/chrome', ['/os/browser/tmp', '/os/browser/profiles/shop/data'], path => path !== '/lib32')
    expect(script).toMatch(/^#!\/bin\/sh\nexec '\/bin\/landlock-run' /)
    expect(script).toContain("--ro '/usr'")
    expect(script).toContain("--ro '/cache/chromium-1'")
    expect(script).toContain("--rw '/os/browser/tmp'")
    expect(script).toContain("--rw '/os/browser/profiles/shop/data'")
    expect(script).not.toContain("'/os/browser'")
    expect(script).not.toContain('/lib32')
    expect(script).not.toMatch(/--r[ow] '\/etc'/)
    expect(script.trimEnd().endsWith(`-- '/cache/chromium-1/chrome-linux64/chrome' "$@"`)).toBe(true)
  })

  it('quotes a path with a quote in it', () => {
    expect(confinedScript('/l', "/o'brien/x/chrome", ['/d'], () => false)).toContain(`'/o'\\''brien/x/chrome'`)
  })
})

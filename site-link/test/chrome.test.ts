import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type ChromeShare, parseRequest, readActivePort, serveChrome } from '../src/chrome.ts'
import { LocalChrome } from '../src/local-chrome.ts'

const BROWSER = '/devtools/browser/0b5f6a0e-1111-4c2d-9e8f-123456789abc'
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean()
})

/** Two connected sockets: `brain` is the brain's end of the stream, `site` what serveChrome gets. */
async function streamPair(): Promise<{ brain: net.Socket, site: net.Socket }> {
  const server = net.createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const accepted = new Promise<net.Socket>(resolve => server.once('connection', resolve))
  const brain = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1')
  const site = await accepted
  cleanups.push(() => {
    brain.destroy()
    site.destroy()
    server.close()
  })
  return { brain, site }
}

/** A stand-in DevTools port that echoes with a prefix. */
async function fakeChrome(): Promise<number> {
  const server = net.createServer(socket => socket.on('data', data => socket.write(`chrome:${data.toString()}`)))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => server.close())
  return (server.address() as net.AddressInfo).port
}

function shareWith(port: number | null, allowed: ChromeShare['allowed'] = () => ({ background: false })): ChromeShare {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-chrome-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'DevToolsActivePort')
  if (port !== null) writeFileSync(file, `${port}\n${BROWSER}`)
  return { allowed, ownActivePort: file, local: new LocalChrome(join(dir, 'local'), () => null) }
}

function firstLine(socket: net.Socket): Promise<string> {
  return new Promise((resolve) => {
    let text = ''
    const onData = (chunk: Buffer) => {
      text += chunk.toString()
      if (text.includes('\n')) {
        socket.off('data', onData)
        resolve(text)
      }
    }
    socket.on('data', onData)
  })
}

describe('the chrome stream', () => {
  it('reads a request line and DevToolsActivePort strictly', () => {
    expect(parseRequest('{"which":"own","caller":"owner"}')).toEqual({ which: 'own', caller: 'owner' })
    expect(parseRequest('{"which":"tab","caller":"owner"}')).toBeNull()
    expect(parseRequest('not json')).toBeNull()
    const share = shareWith(9222)
    expect(readActivePort(share.ownActivePort)).toEqual({ port: 9222, path: BROWSER })
    writeFileSync(share.ownActivePort, '9222\n/devtools/page/x')
    expect(readActivePort(share.ownActivePort)).toHaveProperty('refused')
    expect(readActivePort(join(tmpdir(), 'no-such-file'))).toHaveProperty('refused')
  })

  it('answers the browser path, then carries bytes to Chrome and back', async () => {
    const { brain, site } = await streamPair()
    void serveChrome(site, shareWith(await fakeChrome()))
    brain.write('{"which":"own","caller":"owner"}\n')
    expect(JSON.parse(await firstLine(brain))).toEqual({ path: BROWSER })
    const echoed = new Promise<string>(resolve => brain.once('data', data => resolve(data.toString())))
    brain.write('GET')
    expect(await echoed).toBe('chrome:GET')
  })

  it('refuses when the owner has not shared Chrome, and background work on the owner\'s own Chrome without --background', async () => {
    const port = await fakeChrome()
    const off = await streamPair()
    void serveChrome(off.site, shareWith(port, () => null))
    off.brain.write('{"which":"own","caller":"owner"}\n')
    expect(JSON.parse(await firstLine(off.brain)).refused).toMatch(/not shared/)

    const worker = await streamPair()
    void serveChrome(worker.site, shareWith(port))
    worker.brain.write('{"which":"own","caller":"worker"}\n')
    expect(JSON.parse(await firstLine(worker.brain)).refused).toMatch(/laptop browser/)

    const allowed = await streamPair()
    void serveChrome(allowed.site, shareWith(port, () => ({ background: true })))
    allowed.brain.write('{"which":"own","caller":"worker"}\n')
    expect(JSON.parse(await firstLine(allowed.brain))).toEqual({ path: BROWSER })
  })

  it('says so when debugging is off or the laptop browser cannot start', async () => {
    const off = await streamPair()
    void serveChrome(off.site, shareWith(null))
    off.brain.write('{"which":"own","caller":"owner"}\n')
    expect(JSON.parse(await firstLine(off.brain)).refused).toMatch(/remote debugging/)

    const local = await streamPair()
    void serveChrome(local.site, shareWith(null))
    local.brain.write('{"which":"local","caller":"worker"}\n')
    expect(JSON.parse(await firstLine(local.brain)).refused).toMatch(/not installed/)
  })
})

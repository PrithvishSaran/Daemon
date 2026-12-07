import { readFileSync } from 'node:fs'
import net from 'node:net'
import type { DaemonPaths } from '@daemon/contract'
import { KernelClient, openSiteChrome } from '@daemon/core'
import type { Browser } from 'playwright-core'
import { type ChromeShare, serveChrome } from '@daemon/site-link/chrome'
import type { LinkedMachine } from './machine-choice.ts'

/**
 * Reaching Chrome on a linked machine: a `chrome` stream through the kernel's `sites` pipe, one
 * request line, the site's header line, and then Chrome's DevTools bytes. Playwright speaks
 * WebSocket, so the stream is offered to it on a one-shot loopback port.
 */

export type ChromeWhich = 'own' | 'local'
export interface ChromeRequest {
  readonly which: ChromeWhich
  readonly caller: 'owner' | 'worker'
}

/**
 * Refused by the site, or not reachable: worded for the agent and the owner. `quiet` when there is
 * nothing to tell an agent (no machine linked, Chrome not shared): it just uses the server's browser.
 */
export class ChromeUnavailable extends Error {
  readonly quiet: boolean

  constructor(message: string, quiet = false) {
    super(message)
    this.quiet = quiet
  }
}

const NOT_SHARED = /not shared Chrome/

/** How long Chrome may take, including the owner clicking Allow on Chrome's dialog. */
export const ATTACH_TIMEOUT_MS = 90_000
const HEADER_MS = 20_000
const MAX_HEADER = 2048

/** Reads the site's header line off `socket` and leaves the bytes after it unread. */
export function readHeader(socket: net.Socket): Promise<{ path: string }> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const finish = (error: Error | null, path?: string, rest?: Buffer) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      if (error !== null) return reject(error)
      socket.pause()
      if (rest !== undefined && rest.length > 0) socket.unshift(rest)
      resolve({ path: path! })
    }
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(0x0a)
      if (newline < 0) {
        if (buffer.length > MAX_HEADER) finish(new ChromeUnavailable('The machine answered something that is not Chrome.'))
        return
      }
      let header: { path?: unknown, refused?: unknown }
      try {
        header = JSON.parse(buffer.subarray(0, newline).toString('utf8')) as typeof header
      } catch {
        return finish(new ChromeUnavailable('The machine answered something that is not Chrome.'))
      }
      if (typeof header.refused === 'string') return finish(new ChromeUnavailable(header.refused, NOT_SHARED.test(header.refused)))
      if (typeof header.path !== 'string' || !header.path.startsWith('/devtools/browser/')) return finish(new ChromeUnavailable('The machine answered something that is not Chrome.'))
      finish(null, header.path, buffer.subarray(newline + 1))
    }
    const onClose = () => finish(new ChromeUnavailable('The machine closed the connection; its site link may be older than this one.'))
    const timer = setTimeout(() => finish(new ChromeUnavailable('The machine did not answer in time.')), HEADER_MS)
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.resume()
  })
}

/** One stream to `site` already past its header, on a loopback port Playwright can dial once. */
export async function forward(stream: net.Socket, path: string): Promise<string> {
  const server = net.createServer((socket) => {
    server.close()
    socket.on('error', () => {})
    const end = () => {
      socket.destroy()
      stream.destroy()
    }
    socket.once('close', end)
    stream.once('close', end)
    socket.pipe(stream)
    stream.pipe(socket)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  stream.once('close', () => server.close())
  return `ws://127.0.0.1:${port}${path}`
}

export interface SiteChromeDeps {
  readonly paths: Pick<DaemonPaths, 'sitesPipeName' | 'rpcKeyFile' | 'pipeName'>
  /** The computer to reach, picked per chat (`machine-choice.ts`). */
  readonly site: string
}

/**
 * The owner's computers right now, from the kernel: every linked one, and the computer daemon itself
 * runs on when the owner shared Chrome there (`site-link chrome on`, typed at it). A server brain
 * never has that flag, so it never counts as the owner's computer.
 */
export async function ownerComputers(paths: SiteChromeDeps['paths'], sharedHere: () => boolean): Promise<LinkedMachine[]> {
  const kernel = await KernelClient.connect(paths.pipeName, readFileSync(paths.rpcKeyFile, 'utf8').trim())
  try {
    return computersOf((await kernel.call('console.machines', {})).machines, sharedHere())
  } finally {
    kernel.close()
  }
}

/** The kernel's machine list as the owner's computers: linked ones, and this one only when Chrome is shared here. */
export function computersOf(machines: ReadonlyArray<{ name: string, local: boolean, linked: boolean, platform?: string | null }>, sharedHere: boolean): LinkedMachine[] {
  return machines.filter(m => (m.local ? sharedHere : m.linked)).map(m => ({ name: m.name, platform: m.platform ?? null, ...m.local ? { here: true } : {} }))
}

/** The request line on `stream`, the header back, then Playwright over the rest. */
async function attachOver(stream: net.Socket, request: ChromeRequest, site: string): Promise<{ browser: Browser, site: string }> {
  stream.on('error', () => {})
  stream.write(`${JSON.stringify(request)}\n`)
  let path: string
  try {
    path = (await readHeader(stream)).path
  } catch (error) {
    stream.destroy()
    const refused = error instanceof ChromeUnavailable ? error : new ChromeUnavailable('The machine did not answer.')
    throw new ChromeUnavailable(`${site}: ${refused.message}`, refused.quiet)
  }
  const { chromium } = await import('playwright-core')
  try {
    const browser = await chromium.connectOverCDP(await forward(stream, path), { timeout: ATTACH_TIMEOUT_MS })
    return { browser, site }
  } catch (error) {
    stream.destroy()
    const timedOut = /timeout/i.test(String(error))
    throw new ChromeUnavailable(timedOut
      ? `Chrome on ${site} did not let daemon in. If Chrome shows "Allow remote debugging?", the owner clicks Allow; then try again.`
      : `Chrome on ${site} refused the connection; is remote debugging still on?`)
  }
}

/** Connects Playwright to Chrome on `deps.site`, a linked computer. */
export async function connectSiteChrome(deps: SiteChromeDeps, request: ChromeRequest): Promise<{ browser: Browser, site: string }> {
  let stream: net.Socket
  try {
    stream = await openSiteChrome({ pipeName: deps.paths.sitesPipeName, keyFile: deps.paths.rpcKeyFile, site: deps.site })
  } catch {
    throw new ChromeUnavailable(`${deps.site} is not linked right now.`)
  }
  return attachOver(stream, request, deps.site)
}

/**
 * Chrome on the computer daemon runs on (daemon installed on the owner's PC, not a server). The site
 * link's own answering code serves it over a one-shot loopback port, so the owner's consent and the
 * background rule are the same as on a linked computer.
 */
export async function connectHereChrome(share: ChromeShare, request: ChromeRequest, name: string): Promise<{ browser: Browser, site: string }> {
  const server = net.createServer((socket) => {
    server.close()
    socket.on('error', () => {})
    void serveChrome(socket, share)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const stream = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1')
  await new Promise<void>((resolve, reject) => stream.once('connect', resolve).once('error', reject))
  return attachOver(stream, request, name)
}

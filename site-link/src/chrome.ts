import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { DaemonPaths } from '@daemon/contract'
import { splice } from '@daemon/link'
import { linkFiles } from './files.ts'
import { LocalChrome, portAnswers } from './local-chrome.ts'

/**
 * Chrome on this machine for daemon's agents, allowed here at the keyboard (`chrome on`):
 * - `own`: the owner's everyday Chrome, for app chats the owner watches. The owner also turns on
 *   chrome://inspect/#remote-debugging, and Chrome asks them to Allow each new connection.
 * - `local`: the laptop browser, a Chrome with daemon's own profile, for automations.
 * Background work (Tickets) may use the owner's Chrome only with `chrome on --background`.
 *
 * A `chrome` stream carries one request line from the brain, one header line back, then the bytes
 * of Chrome's DevTools port on loopback.
 */

export type ChromeWhich = 'own' | 'local'
export interface ChromeRequest {
  readonly which: ChromeWhich
  readonly caller: 'owner' | 'worker'
}
export type ChromeHeader = { readonly path: string } | { readonly refused: string }

export interface ChromeShare {
  /** What the owner allowed, or null when they have not shared Chrome. */
  readonly allowed: () => { readonly background: boolean } | null
  /** Chrome writes its DevTools port (line 1) and browser path (line 2) here while debugging is on. */
  readonly ownActivePort: string
  readonly local: LocalChrome
}

const CONNECT_MS = 5000
const REQUEST_MS = 5000
const MAX_REQUEST = 512
const BROWSER_PATH = /^\/devtools\/browser\/[0-9a-f-]{8,64}$/

function flagFile(paths: DaemonPaths): string {
  return join(linkFiles(paths).dir, 'chrome.json')
}

/** Where Chrome's default user data folder keeps `DevToolsActivePort` on this platform. */
export function activePortFile(platform = process.platform, env = process.env, home = homedir()): string {
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data', 'DevToolsActivePort')
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort')
  return join(home, '.config', 'google-chrome', 'DevToolsActivePort')
}

export function readAllowed(paths: DaemonPaths): { background: boolean } | null {
  try {
    const value = JSON.parse(readFileSync(flagFile(paths), 'utf8')) as { on?: unknown, background?: unknown }
    return value.on === true ? { background: value.background === true } : null
  } catch {
    return null
  }
}

export function chromeShare(paths: DaemonPaths): ChromeShare {
  return { allowed: () => readAllowed(paths), ownActivePort: activePortFile(), local: new LocalChrome(join(paths.osHome, 'browser-local', 'profile')) }
}

/** `chrome on [--background] | off | status`. */
export function setChrome(paths: DaemonPaths, on: boolean, background = false): string[] {
  const file = flagFile(paths)
  if (!on) {
    rmSync(file, { force: true })
    return ['daemon\'s agents may no longer use Chrome on this machine. A connection already open stays until Chrome or the link closes it.']
  }
  // On a brain (daemon on this PC itself) the link folder may not exist yet.
  mkdirSync(linkFiles(paths).dir, { recursive: true })
  writeFileSync(file, JSON.stringify({ on: true, background, at: new Date().toISOString() }))
  return [
    `Shared. App chats can now use your own Chrome${background ? ', and so can background work' : ''}; automations use the laptop browser (a separate Chrome with daemon's own profile).`,
    'One step left for your own Chrome: open chrome://inspect/#remote-debugging in Chrome and turn remote debugging on. Chrome then asks you to Allow when daemon connects.',
    'The laptop browser needs nothing more. Turn sharing off with: chrome off',
  ]
}

export function chromeStatus(paths: DaemonPaths, share: Pick<ChromeShare, 'ownActivePort'> = { ownActivePort: activePortFile() }): string[] {
  const allowed = readAllowed(paths)
  if (allowed === null) return ['Chrome is not shared with daemon. Share it with: chrome on']
  const debugging = existsSync(share.ownActivePort)
  return [
    `Chrome is shared with daemon's app chats${allowed.background ? ' and background work' : ''}.`,
    debugging ? 'Your Chrome has remote debugging on.' : 'Your Chrome has remote debugging off: open chrome://inspect/#remote-debugging and turn it on.',
  ]
}

/** Chrome's DevTools port and browser path from `DevToolsActivePort`, or why there are none. */
export function readActivePort(file: string): { port: number, path: string } | { refused: string } {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { refused: 'Chrome is not open with remote debugging on (chrome://inspect/#remote-debugging).' }
  }
  const [portLine, pathLine] = text.split(/\r?\n/)
  const port = Number(portLine)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || pathLine === undefined || !BROWSER_PATH.test(pathLine)) {
    return { refused: 'Chrome\'s DevToolsActivePort file is not readable.' }
  }
  return { port, path: pathLine }
}

/** The brain's request line, or null when it is not one. */
export function parseRequest(line: string): ChromeRequest | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>
    if ((value.which !== 'own' && value.which !== 'local') || (value.caller !== 'owner' && value.caller !== 'worker')) return null
    return { which: value.which, caller: value.caller }
  } catch {
    return null
  }
}

function readLine(stream: Duplex): Promise<string | null> {
  return new Promise((resolve) => {
    let buffer = Buffer.alloc(0)
    const finish = (line: string | null, rest?: Buffer) => {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.pause()
      if (rest !== undefined && rest.length > 0) stream.unshift(rest)
      resolve(line)
    }
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(0x0a)
      if (newline >= 0) return finish(buffer.subarray(0, newline).toString('utf8'), buffer.subarray(newline + 1))
      if (buffer.length > MAX_REQUEST) finish(null)
    }
    const onEnd = () => finish(null)
    const timer = setTimeout(() => finish(null), REQUEST_MS)
    stream.on('data', onData)
    stream.once('end', onEnd)
  })
}

export async function serveChrome(stream: Duplex, share: ChromeShare | undefined): Promise<void> {
  const refuse = (reason: string) => void stream.end(`${JSON.stringify({ refused: reason } satisfies ChromeHeader)}\n`)
  const request = parseRequest(await readLine(stream) ?? '')
  if (request === null) return void stream.destroy()
  const allowed = share?.allowed() ?? null
  if (share === undefined || allowed === null) return refuse('The owner has not shared Chrome on this machine (site-link chrome on).')
  if (request.which === 'own' && request.caller === 'worker' && !allowed.background) return refuse('Background work may not use the owner\'s own Chrome; use the laptop browser.')
  let file = share.ownActivePort
  if (request.which === 'local') {
    try {
      file = await share.local.ensure(async () => {
        const active = readActivePort(share.local.activePortFile)
        return 'port' in active && await portAnswers(active.port)
      })
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error))
    }
  }
  const active = readActivePort(file)
  if ('refused' in active) return refuse(active.refused)
  const socket = net.connect(active.port, '127.0.0.1')
  const timer = setTimeout(() => socket.destroy(new Error('timed out')), CONNECT_MS)
  socket.once('error', () => {
    clearTimeout(timer)
    refuse('Chrome\'s DevTools port is not answering; is remote debugging still on?')
  })
  socket.once('connect', () => {
    clearTimeout(timer)
    socket.removeAllListeners('error')
    socket.on('error', () => {})
    stream.write(`${JSON.stringify({ path: active.path } satisfies ChromeHeader)}\n`)
    splice(stream, socket)
    stream.resume()
  })
}

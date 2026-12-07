import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'

/**
 * The laptop browser: a Chrome of daemon's own, with its own profile, for automations and background
 * work, so they never touch the owner's tabs. A profile that is not Chrome's default may open a
 * DevTools port itself, so this needs neither chrome://inspect nor an Allow click.
 */

const START_WAIT_MS = 15_000
const POLL_MS = 200

/** Chrome's usual install places; the first that exists wins. */
export function chromeExecutable(platform = process.platform, env = process.env): string | null {
  const candidates = platform === 'win32'
    ? [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter((d): d is string => d !== undefined).map(d => join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    : platform === 'darwin'
      ? ['/Applications', ...env.HOME === undefined ? [] : [join(env.HOME, 'Applications')]].map(d => join(d, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'))
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  return candidates.find(existsSync) ?? null
}

export function portAnswers(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export class LocalChrome {
  private child: ChildProcess | null = null
  private starting: Promise<string> | null = null
  readonly profileDir: string
  private readonly executable: () => string | null

  constructor(profileDir: string, executable: () => string | null = () => chromeExecutable()) {
    this.profileDir = profileDir
    this.executable = executable
  }

  /** Its `DevToolsActivePort` file, once it runs; the caller reads and checks it like the owner's. */
  get activePortFile(): string {
    return join(this.profileDir, 'DevToolsActivePort')
  }

  /** Starts it unless it already runs; resolves to the `DevToolsActivePort` file. */
  ensure(running: () => Promise<boolean>): Promise<string> {
    this.starting ??= this.start(running).finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async start(running: () => Promise<boolean>): Promise<string> {
    if (await running()) return this.activePortFile
    const exe = this.executable()
    if (exe === null) throw new Error('Google Chrome is not installed on this machine.')
    mkdirSync(this.profileDir, { recursive: true })
    rmSync(this.activePortFile, { force: true })
    this.child = spawn(exe, [
      `--user-data-dir=${this.profileDir}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--no-first-run', '--no-default-browser-check', 'about:blank',
    ], { detached: true, stdio: 'ignore', windowsHide: false })
    this.child.unref()
    this.child.once('exit', () => {
      this.child = null
    })
    const deadline = Date.now() + START_WAIT_MS
    while (Date.now() < deadline) {
      if (existsSync(this.activePortFile) && await running()) return this.activePortFile
      await new Promise(resolve => setTimeout(resolve, POLL_MS))
    }
    throw new Error('The laptop browser did not start in time.')
  }
}

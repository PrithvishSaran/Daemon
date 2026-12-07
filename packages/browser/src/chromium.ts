import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromeExecutable } from '@daemon/site-link/local-chrome'
import type { BrowserPaths } from './paths.ts'

/**
 * How Chromium starts on this machine. Chromium's own sandbox is always the first choice. Where the
 * OS refuses it (Ubuntu 24.04 restricts unprivileged user namespaces), Chromium runs confined by
 * Landlock instead, which needs no privileges: it can read system files and write only its own
 * folders, so a hostile page cannot reach daemon's credentials, its database or another login.
 */

export type Isolation = 'chromium-sandbox' | 'landlock' | 'none'

export interface LaunchPlan {
  /** Starts the Chromium that throwaway sessions share. */
  readonly executablePath: string
  /** Starts a logged-in profile's own Chromium, the only one that can touch that profile's data. */
  readonly executableFor: (profileData: string) => string
  readonly args: readonly string[]
  readonly chromiumSandbox: boolean
  readonly env: Readonly<Record<string, string>>
  readonly isolation: Isolation
}

const INSTALL_TIMEOUT_MS = 10 * 60_000
const PROBE_TIMEOUT_MS = 20_000

const COMMON_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--mute-audio',
  '--renderer-process-limit=4',
  // WebRTC must not open UDP around the filter proxy.
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
]

/**
 * The shared browser behind private sessions, when `lean` is on. Measured on the VPS (Ubuntu 24.04,
 * one Wikipedia page): 337 MB in 7 processes before, 270 MB in 4 after; GitHub 407 to 335 MB.
 * V8's lite mode saved little more and slows every page, so it is not used.
 */
export const LEAN_ARGS = [
  '--in-process-gpu',
  '--enable-features=NetworkServiceInProcess2',
  '--disable-site-isolation-trials',
  '--disable-features=IsolateOrigins,site-per-process,Translate,OptimizationHints,MediaRouter,BackForwardCache,InterestFeedContentSuggestions',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-extensions',
  '--disable-sync',
  '--renderer-process-limit=2',
]

/** System folders Chromium reads when confined. Paths that do not exist here are skipped. */
const READ_ONLY = ['/usr', '/lib', '/lib32', '/lib64', '/bin', '/sbin', '/proc', '/sys', '/dev', '/etc/fonts', '/etc/ssl', '/etc/ca-certificates', '/etc/alternatives', '/etc/ld.so.cache', '/etc/passwd', '/etc/group', '/etc/nsswitch.conf', '/etc/resolv.conf', '/etc/hosts', '/etc/localtime',
  // Managed policy, such as the default search engine set on the server (Google answers its own CAPTCHA to datacenter addresses).
  '/etc/opt/chrome_for_testing/policies']
const WRITABLE = ['/dev/null', '/dev/shm']

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** The shell wrapper that starts `chrome` under `landlock-run`, able to write only `folders`. */
export function confinedScript(launcher: string, chrome: string, folders: readonly string[], exists: (path: string) => boolean = existsSync): string {
  const readable = [...READ_ONLY.filter(exists), dirname(dirname(chrome))]
  const writable = [...WRITABLE.filter(exists), ...folders]
  const grants = [...readable.map(path => `--ro ${quote(path)}`), ...writable.map(path => `--rw ${quote(path)}`)].join(' ')
  return `#!/bin/sh\nexec ${quote(launcher)} ${grants} -- ${quote(chrome)} "$@"\n`
}

function landlockLauncher(): Promise<string | null> {
  return import('@deepseek-ai/node-addon-system/landlock-run')
    .then(({ launcherPath }) => new Promise<string | null>((resolve) => {
      const path = launcherPath()
      execFile(path, ['--probe'], { timeout: 5000 }, error => resolve(error ? null : path))
    }))
    .catch(() => null)
}

/** Chromium's environment: the system's, with daemon's own settings and anything secret-looking taken out. */
export function chromiumEnv(paths: Pick<BrowserPaths, 'homeDir' | 'tmpDir'>, parent: NodeJS.ProcessEnv): Record<string, string> {
  const kept = Object.entries(parent).filter((entry): entry is [string, string] => entry[1] !== undefined && !/^(DAEMON|DSH)_|token|secret|password|credential|api_?key/i.test(entry[0]))
  return { ...Object.fromEntries(kept), HOME: paths.homeDir, TMPDIR: paths.tmpDir, XDG_CONFIG_HOME: join(paths.homeDir, '.config'), XDG_CACHE_HOME: join(paths.homeDir, '.cache') }
}

/** Downloads Playwright's Chromium on first use. */
function installChromium(): Promise<void> {
  const cli = join(dirname(fileURLToPath(import.meta.resolve('playwright-core/package.json'))), 'cli.js')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS)
    child.once('error', reject)
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`installing Chromium failed (exit ${code ?? 'killed'}); check this machine can reach cdn.playwright.dev`))
    })
  })
}

/**
 * Works out how to launch Chromium here, installing it if this is the first use. On Windows and
 * macOS (daemon installed on the owner's PC) the installed Google Chrome is used when there is one:
 * Playwright's own Chromium build can refuse to start there (seen on the owner's laptop: "spawn
 * UNKNOWN", side-by-side configuration), and it would be a second large download besides.
 */
export async function planLaunch(paths: BrowserPaths, installed: () => string | null = chromeExecutable): Promise<LaunchPlan> {
  const { chromium } = await import('playwright-core')
  for (const dir of [paths.dir, paths.tmpDir, paths.homeDir]) mkdirSync(dir, { recursive: true })
  const local = process.platform === 'linux' ? null : installed()
  const chrome = local ?? chromium.executablePath()
  if (!existsSync(chrome)) await installChromium()
  const env = chromiumEnv(paths, process.env)
  const sandboxed: LaunchPlan = { executablePath: chrome, executableFor: () => chrome, args: COMMON_ARGS, chromiumSandbox: true, env, isolation: 'chromium-sandbox' }
  if (process.platform !== 'linux') return sandboxed
  try {
    const browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true, args: [...COMMON_ARGS], env, timeout: PROBE_TIMEOUT_MS })
    await browser.close()
    return sandboxed
  } catch {
    // Chromium's sandbox is refused on this machine; fall through to Landlock.
  }
  const unsandboxed = [...COMMON_ARGS, '--no-sandbox', '--no-zygote']
  const launcher = await landlockLauncher()
  if (launcher === null) return { executablePath: chrome, executableFor: () => chrome, args: unsandboxed, chromiumSandbox: false, env, isolation: 'none' }
  // The wrappers, the service's token and every other profile stay out of Chromium's reach.
  const shared = [paths.tmpDir, paths.homeDir]
  const wrapper = (file: string, folders: readonly string[]) => {
    const path = join(paths.dir, file)
    writeFileSync(path, confinedScript(launcher, chrome, folders))
    chmodSync(path, 0o700)
    return path
  }
  return {
    executablePath: wrapper('confined-chrome.sh', shared),
    executableFor: profileData => wrapper(`confined-${basename(dirname(profileData))}.sh`, [...shared, profileData]),
    args: unsandboxed,
    chromiumSandbox: false,
    env,
    isolation: 'landlock',
  }
}

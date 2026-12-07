import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Everything the browser service keeps, under `<OS_HOME>/browser`. */
export interface BrowserPaths {
  readonly dir: string
  /** One folder per logged-in profile: `<name>/data` is Chromium's, `<name>/meta.json` is daemon's. */
  readonly profilesDir: string
  readonly outputDir: string
  readonly tmpDir: string
  readonly homeDir: string
  readonly endpointFile: string
  readonly settingsFile: string
  readonly auditFile: string
  readonly logFile: string
  /** Written by cloud-chrome/install.sh: the cloud Chrome's DevTools and the panel's password. */
  readonly cloudFile: string
  /** Which of the owner's computers each app chat works on (`machine-choice.ts`). */
  readonly chatMachinesFile: string
}

export function browserPaths(osHome: string): BrowserPaths {
  const dir = join(osHome, 'browser')
  return {
    dir,
    profilesDir: join(dir, 'profiles'),
    outputDir: join(dir, 'output'),
    tmpDir: join(dir, 'tmp'),
    homeDir: join(dir, 'home'),
    endpointFile: join(dir, 'service.json'),
    settingsFile: join(dir, 'settings.json'),
    auditFile: join(dir, 'audit.jsonl'),
    logFile: join(dir, 'service.log'),
    cloudFile: join(dir, 'cloud-chrome.json'),
    chatMachinesFile: join(dir, 'chat-machines.json'),
  }
}

/** Where the running service listens, and the bearer it requires. The file is readable by its owner only. */
export interface Endpoint {
  readonly port: number
  readonly token: string
}

export function readEndpoint(osHome: string): Endpoint | null {
  const file = browserPaths(osHome).endpointFile
  if (!existsSync(file)) return null
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Endpoint>
    return typeof value.port === 'number' && typeof value.token === 'string' ? { port: value.port, token: value.token } : null
  } catch {
    return null
  }
}

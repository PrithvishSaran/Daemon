import { existsSync, readFileSync } from 'node:fs'

/** The owner's choices for the browser service, from `<OS_HOME>/browser/settings.json`. Every field is optional there. */
export interface BrowserSettings {
  /** Most sessions open at once; the machine's free memory can lower this further. */
  readonly maxSessions: number
  /** An unused session closes after this long. */
  readonly idleMinutes: number
  /** No new session starts when it would leave less RAM than this. */
  readonly minFreeMb: number
  /** Public hosts a background worker's browser may reach (`example.com`, `*.example.com`, or `*`). Loopback is always allowed. */
  readonly workerHosts: readonly string[]
  /** Logged-in profiles a background worker may open. */
  readonly workerProfiles: readonly string[]
  /** Loopback ports no browser may reach: daemon's own services. */
  readonly blockedPorts: readonly number[]
  /**
   * Run the shared browser behind private sessions lean: about 70 MB less per page and 4 processes
   * instead of 7, by keeping the GPU and network service in the main process and putting cross-site
   * frames in their page's renderer. That last part gives up Chromium's site isolation there, so a
   * site logged in to inside a private session is less shielded from a hostile page in the same tab.
   * Logged-in profiles always keep full isolation.
   */
  readonly lean: boolean
  /**
   * The linked machine whose Chrome app chats use. Null asks every linked machine in turn, which is
   * right with one laptop; the machine itself decides (`site-link chrome on`).
   */
  readonly chromeSite: string | null
}

export const DEFAULT_SETTINGS: BrowserSettings = {
  maxSessions: 6,
  idleMinutes: 15,
  minFreeMb: 600,
  workerHosts: [],
  workerProfiles: [],
  blockedPorts: [3080, 3090, 3091, 3093, 47801, 47802, 47803, 47810, 5977, 6080],
  lean: true,
  chromeSite: null,
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const isPorts = (value: unknown): value is number[] => Array.isArray(value) && value.every(item => Number.isInteger(item) && item > 0 && item < 65536)
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0

/** Reads the file over the defaults. A field that is the wrong type keeps its default; `blockedPorts` only ever adds. */
export function parseSettings(raw: unknown): BrowserSettings {
  const value = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    maxSessions: isCount(value.maxSessions) ? value.maxSessions : DEFAULT_SETTINGS.maxSessions,
    idleMinutes: isCount(value.idleMinutes) ? value.idleMinutes : DEFAULT_SETTINGS.idleMinutes,
    minFreeMb: isCount(value.minFreeMb) ? value.minFreeMb : DEFAULT_SETTINGS.minFreeMb,
    workerHosts: isStrings(value.workerHosts) ? value.workerHosts : DEFAULT_SETTINGS.workerHosts,
    workerProfiles: isStrings(value.workerProfiles) ? value.workerProfiles : DEFAULT_SETTINGS.workerProfiles,
    blockedPorts: [...new Set([...DEFAULT_SETTINGS.blockedPorts, ...isPorts(value.blockedPorts) ? value.blockedPorts : []])],
    lean: typeof value.lean === 'boolean' ? value.lean : DEFAULT_SETTINGS.lean,
    chromeSite: typeof value.chromeSite === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value.chromeSite) ? value.chromeSite : DEFAULT_SETTINGS.chromeSite,
  }
}

export function loadSettings(file: string): BrowserSettings {
  if (!existsSync(file)) return DEFAULT_SETTINGS
  try {
    return parseSettings(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return DEFAULT_SETTINGS
  }
}

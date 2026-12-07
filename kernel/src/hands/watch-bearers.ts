import { randomBytes } from 'node:crypto'
import { hashToken } from './bearers.ts'

/**
 * Proxy credentials for watch runs: a `deps` audit needs
 * its package registry, and on a machine whose egress rule allows only the three loopback ports the
 * proxy is its one way out. A watch run has no Ticket, so its bearer lives here: minted when the
 * relay claims the job, held in memory only, valid for that run's timeout and reaching only the hosts
 * named when the job was queued. A kernel restart drops them all; the job is claimed again.
 */

const GRACE_MS = 60_000

interface Held {
  readonly watchId: string
  readonly allow: readonly string[]
  readonly until: number
}

export class WatchBearers {
  private readonly held = new Map<string, Held>()
  private readonly now: () => Date

  constructor(now: () => Date) {
    this.now = now
  }

  mint(watchId: string, allow: readonly string[], timeoutSeconds: number): string {
    this.sweep()
    const token = randomBytes(32).toString('base64url')
    this.held.set(hashToken(token), { watchId, allow, until: this.now().getTime() + timeoutSeconds * 1000 + GRACE_MS })
    return token
  }

  resolve(token: string): { watchId: string, allow: readonly string[] } | null {
    const held = this.held.get(hashToken(token))
    if (held === undefined || held.until < this.now().getTime()) return null
    return { watchId: held.watchId, allow: held.allow }
  }

  private sweep(): void {
    const at = this.now().getTime()
    for (const [hash, held] of this.held) if (held.until < at) this.held.delete(hash)
  }
}

/** The registry a package manager's audit talks to: the only host its watch run may reach. */
export function registryOf(packageManager: string | null): string[] {
  return packageManager === 'npm' || packageManager === 'pnpm' ? ['registry.npmjs.org'] : []
}

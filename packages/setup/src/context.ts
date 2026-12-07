import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DaemonPaths } from '@daemon/contract'
import type { SetupSession } from './session.ts'

/** Everything a setup section needs to know about this install. */
export interface SetupContext {
  readonly paths: DaemonPaths
  readonly harnessDir: string
  readonly nodePath: string
  /** Opens (once) the dsh process that performs sign-ins and key writes. */
  session(): Promise<SetupSession>
}

export const PROFILE = 'daemon'
export const SETUP_PROFILE = 'daemon-setup'

export function profilePatch(paths: DaemonPaths, profile: string): string {
  return join(paths.dshHome, 'profiles', profile, 'cordis.patch.yml')
}

export function gatewayYaml(paths: DaemonPaths): string {
  return join(paths.osHome, 'gateway.yaml')
}

export function policyInbox(paths: DaemonPaths): string {
  return join(paths.osHome, 'policy', 'pending.yaml')
}

/** Logins daemon keeps apart from everything else: its own grants, no refresh-token conflicts. */
export function separateStore(paths: DaemonPaths): string {
  return join(paths.dshHome, '.credentials.yaml')
}

/** The owner's own dsh store, shared with their dsh under its lock. */
export function sharedStore(): string {
  return join(homedir(), '.dsh', '.credentials.yaml')
}

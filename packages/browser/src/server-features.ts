import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { type DaemonPaths, loadInstall } from '@daemon/contract'

/**
 * What only daemon on an always-on server has, and whether this install has it, so the app can say
 * so instead of failing when the owner tries. On the owner's own PC most are off, and that is normal.
 */
export interface ServerFeatures {
  /** Other computers can link: `install.yaml` has a `brain.link` listener. */
  readonly link: boolean
  /** The cloud Chrome (`cloud-chrome/install.sh`, Linux servers). */
  readonly cloudChrome: boolean
  /** The in-app browser on a virtual display (Linux with Xvfb and noVNC). */
  readonly desk: boolean
  /** Workers run under their own `dsh-hands` account (the administrator install), not the owner's. */
  readonly workerAccount: boolean
}

/** The worker account's data folder, made by `hands-daemon/scripts/install-hands.{ps1,sh}`. */
const WORKER_ROOT = process.platform === 'win32' ? String.raw`C:\ProgramData\dsh-hands` : '/var/lib/dsh-hands'

export function serverFeatures(paths: Pick<DaemonPaths, 'installYaml' | 'handsRoot'>, has: { cloudChrome: boolean, desk: boolean }, exists: (path: string) => boolean = existsSync): ServerFeatures {
  let link = false
  try {
    const install = loadInstall(paths.installYaml)
    link = install.role === 'brain' && install.brain.link !== undefined
  } catch {
    // A broken install.yaml stops the kernel itself; here it only means "no link".
  }
  // The folder alone is not enough: another install on the same machine may have made it.
  const workerAccount = resolve(paths.handsRoot).toLowerCase() === WORKER_ROOT.toLowerCase() && exists(WORKER_ROOT)
  return { link, cloudChrome: has.cloudChrome, desk: has.desk, workerAccount }
}

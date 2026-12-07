import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type FolderOffer, loadInstall, resolvePaths } from '@daemon/contract'
import type { AuditSnapshot } from './boot-audit.ts'

const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'acl-snapshot.ps1')

/**
 * The paths the audit guards. A folder the site offers read-only (copy mode) is
 * guarded too: a folder made at the top of a drive inherits Modify for Authenticated Users, which would let
 * an unsandboxed check or probe change the owner's files.
 */
export function defaultTargets(home = homedir(), offers: Readonly<Record<string, FolderOffer>> = siteOffers()): { secrets: string[], protected: string[] } {
  const runtime = 'C:\\Program Files\\daemon\\runtime'
  return {
    secrets: [join(home, '.dsh'), join(home, '.dsh', '.credentials.yaml'), join(home, '.daemon'), join(home, '.daemon', 'os', 'os.db'), join(home, '.codex')],
    protected: [runtime, join(runtime, 'daemon'), join(runtime, 'node24'), ...Object.values(offers).filter(o => o.access === 'read').map(o => o.path)],
  }
}

/** The folders this install offers as a site; none on a brain. A broken install.yaml throws, so the audit fails closed. */
export function siteOffers(): Record<string, FolderOffer> {
  const install = loadInstall(resolvePaths().installYaml)
  return install.role === 'site' ? install.site.folders : {}
}

/** Runs the read-only snapshot script. */
export function takeSnapshot(targets = defaultTargets(), account = 'dsh-hands'): AuditSnapshot {
  const out = execFileSync(POWERSHELL, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    '-Account', account, '-Secrets', targets.secrets.join(','), '-Protected', targets.protected.join(','),
  ], { encoding: 'utf8' })
  return JSON.parse(out) as AuditSnapshot
}

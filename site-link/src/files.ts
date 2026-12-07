import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type DaemonPaths, type InstallConfig, InstallConfigSchema, type SiteInstall, loadInstall } from '@daemon/contract'
import { parse, stringify } from 'yaml'

/** Where a site keeps its link state: its private key and the link's last status, under the owner's profile. */
export function linkFiles(paths: DaemonPaths): { dir: string, key: string, nextKey: string, status: string } {
  const dir = join(paths.osHome, 'link')
  return { dir, key: join(dir, 'site.key'), nextKey: join(dir, 'site.key.next'), status: join(dir, 'status.json') }
}

export function readSite(paths: DaemonPaths): SiteInstall {
  const install = loadInstall(paths.installYaml)
  if (install.role !== 'site') throw new Error('this install is not a site (no role: site in install.yaml); run daemon site join first')
  return install.site
}

/** Writes `install.yaml` whole, then renames, so a crash leaves the old file or the new one. */
export function writeInstall(paths: DaemonPaths, install: InstallConfig): void {
  const checked = InstallConfigSchema.parse(install)
  mkdirSync(dirname(paths.installYaml), { recursive: true })
  const header = '# The role of this install. Never backed up; written by daemon site join/offer/leave.\n'
  writeFileSync(`${paths.installYaml}.tmp`, header + stringify(checked))
  renameSync(`${paths.installYaml}.tmp`, paths.installYaml)
}

export function updateSite(paths: DaemonPaths, change: (site: SiteInstall) => SiteInstall): SiteInstall {
  const next = change(readSite(paths))
  writeInstall(paths, { role: 'site', site: next })
  return next
}

/** The one value the running site link writes: a validated, higher epoch. */
export function saveEpoch(paths: DaemonPaths, epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch < 1) return
  updateSite(paths, site => (epoch > site.epochSeen ? { ...site, epochSeen: epoch } : site))
}

export function writeSecret(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, { mode: 0o600 })
  if (process.platform !== 'win32') chmodSync(file, 0o600)
}

export function readOsInstallId(paths: DaemonPaths): string {
  if (!existsSync(paths.osYaml)) throw new Error(`${paths.osYaml} is missing: run the installer on this machine first`)
  const id = (parse(readFileSync(paths.osYaml, 'utf8')) as { installId?: unknown }).installId
  if (typeof id !== 'string') throw new Error(`${paths.osYaml} has no installId`)
  return id
}

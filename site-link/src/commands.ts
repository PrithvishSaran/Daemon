import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { type DaemonPaths, SITE_NAME, loadInstall, toSiteName } from '@daemon/contract'
import { fingerprint, newSiteKey, publicOf } from '@daemon/link'
import { closeToOthers } from './acl.ts'
import { WORKER, grantWorker, revokeWorker } from './grant.ts'
import type { Audit } from './link.ts'
import { linkFiles, readOsInstallId, readSite, updateSite, writeInstall, writeSecret } from './files.ts'

/**
 * `daemon site join|offer|withdraw|status|rotate|leave`, typed on the site. Each
 * returns the lines to print; none of them reaches the brain except `join`, which enrols once.
 */

/**
 * `daemon site join <link address> --code ABCD-1234 [--name laptop]`. The name is a suggestion, this
 * computer's name by default; the brain uses it only when the owner's code named no machine.
 */
export async function join(paths: DaemonPaths, input: { brain: string, code: string, name?: string }, audit: () => Promise<Audit>): Promise<string[]> {
  if (input.name !== undefined && !SITE_NAME.test(input.name)) throw new Error(`"${input.name}" is not a machine name (lower-case letters, digits, dashes)`)
  const current = loadInstall(paths.installYaml)
  if (current.role === 'site') throw new Error(`this install is already site ${current.site.name} of ${current.site.brain}; run daemon site leave first`)
  // A brain on the internet must never run commands here as the owner.
  const checked = await audit()
  if (!checked.installed || !checked.ok) throw new Error(`the worker principal must be installed and its audit must pass before this machine lends its hands (${checked.detail})`)
  const brain = new URL(input.brain)
  if (brain.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(brain.hostname)) throw new Error('the link address must be https')
  const key = newSiteKey()
  const res = await fetch(new URL('/link/enrol', brain), {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ code: input.code, publicKey: key.publicKey, installId: readOsInstallId(paths), platform: process.platform, name: input.name ?? toSiteName(hostname()) ?? '' }),
  })
  const answer = await res.json().catch(() => ({})) as { ok?: boolean, reason?: string, site?: string, deployment?: string, epoch?: number, fingerprint?: string }
  if (!res.ok || answer.ok !== true || typeof answer.site !== 'string' || !SITE_NAME.test(answer.site) || typeof answer.deployment !== 'string' || !Number.isSafeInteger(answer.epoch)) {
    throw new Error(`the brain refused: ${answer.reason ?? `HTTP ${res.status}`}`)
  }
  writeSecret(linkFiles(paths).key, key.privatePem)
  writeInstall(paths, { role: 'site', site: { name: answer.site, brain: brain.origin, deployment: answer.deployment, epochSeen: answer.epoch!, folders: {} } })
  const print = fingerprint(key.publicKey)
  return [
    `Joined as site ${answer.site} (key ${print}). The brain sent you a message with the same key; if it differs, run daemon site leave.`,
    'Restart the stack: it seals this install\'s own state (if any) and starts the site link. Offer folders with daemon site offer <folder> as <name>.',
  ]
}

/**
 * `daemon site offer <folder> as <name> [--write]`: lends a folder to the brain; read-only (copy mode)
 * unless --write. The worker principal's access is set here as the folder's owner; the running site
 * link sees the new offer in `install.yaml` and tells the brain within seconds.
 */
export function offer(paths: DaemonPaths, input: { folder: string, name: string, write: boolean }, grant: typeof grantWorker = grantWorker): string[] {
  if (!SITE_NAME.test(input.name)) throw new Error(`"${input.name}" is not a folder name (lower-case letters, digits, dashes)`)
  if (!isAbsolute(input.folder) || !existsSync(input.folder) || !statSync(input.folder).isDirectory()) throw new Error(`${input.folder} is not an existing folder`)
  const path = realpathSync.native(resolve(input.folder))
  for (const home of [paths.dshHome, paths.handsRoot]) {
    if (!existsSync(home)) continue
    const own = realpathSync.native(home)
    if (within(own, path) || within(path, own)) throw new Error(`${input.folder} overlaps daemon's own folder ${home}`)
  }
  const access = input.write ? 'write' as const : 'read' as const
  const closed = input.write ? [] : closeToOthers(path)
  const site = updateSite(paths, s => ({ ...s, folders: { ...s.folders, [input.name]: { path, access } } }))
  const granted = grant(path, input.write)
  // A Linux service sandbox (ProtectSystem=strict) also needs the folder named in a drop-in, which only root can write.
  const unit = input.write && process.platform !== 'win32' ? grantLines(path, true).slice(-1) : []
  return [
    `Offered ${path} as ${input.name} (${access === 'write' ? 'direct mode allowed' : 'copy mode only'}).`,
    ...closed,
    ...granted.ok
      ? [`Gave the worker principal ${input.write ? 'read and write access (not .git/hooks or .git/config)' : 'read access'}.`, ...unit.length > 0 ? ['As root, also:', ...unit] : []]
      : [`Could not give the worker principal access (${granted.reason}). As an administrator, run:`, ...grantLines(path, input.write)],
    `The running site link tells the brain within seconds: ask daemon for work in ${site.name}:${input.name}.`,
  ]
}

/** `daemon site withdraw <name>`: the folder is no longer offered, and the worker principal's entries on it are removed. */
export function withdraw(paths: DaemonPaths, name: string, revoke: typeof revokeWorker = revokeWorker): string[] {
  const offered = readSite(paths).folders[name]
  if (offered === undefined) {
    const names = Object.keys(readSite(paths).folders)
    throw new Error(`no folder named ${name} is offered${names.length > 0 ? ` (offered: ${names.join(', ')})` : ''}`)
  }
  updateSite(paths, site => ({ ...site, folders: Object.fromEntries(Object.entries(site.folders).filter(([n]) => n !== name)) }))
  const revoked = existsSync(offered.path) ? revoke(offered.path) : { ok: true as const }
  return [
    `Withdrew ${name} (${offered.path}): the brain can no longer start work there once the running site link tells it, within seconds.`,
    revoked.ok ? 'Removed the worker principal\'s entries on it.' : `Could not remove the worker principal's entries (${revoked.reason}); as an administrator: icacls "${offered.path}" /remove ${WORKER}`,
  ]
}

/**
 * The access grant workers need; with --write, .git/hooks and .git/config stay closed to workers.
 * A read-only offer is first closed to other accounts ({@link closeToOthers}); the deny of every write right but DELETE
 * keeps writes out should a broad grant come back. It names specific rights: `W` includes SYNCHRONIZE, whose deny would
 * also break reads, and a DELETE deny breaks the copy-mode clone (Git for Windows opens with DELETE).
 */
export function grantLines(path: string, write: boolean): string[] {
  if (process.platform === 'win32') {
    return [
      `  icacls "${path}" /grant "dsh-hands:(OI)(CI)${write ? 'M' : 'RX'}"`,
      ...write
        ? [`  icacls "${path}\\.git\\hooks" /deny "dsh-hands:(OI)(CI)W"`, `  icacls "${path}\\.git\\config" /deny "dsh-hands:W"`]
        : [`  icacls "${path}" /deny "dsh-hands:(OI)(CI)(WD,AD,WEA,WA,DC,WDAC,WO)"`],
    ]
  }
  return [
    `  setfacl -R -m u:dsh-hands:${write ? 'rwX' : 'rX'} '${path}' && setfacl -R -d -m u:dsh-hands:${write ? 'rwX' : 'rX'} '${path}'`,
    ...write ? [`  setfacl -R -m u:dsh-hands:rX '${path}/.git/hooks' '${path}/.git/config'`, `  add '${path}' to ReadWritePaths= in a drop-in for dsh-hands.service`] : [`  add '${path}' to ReadOnlyPaths= in a drop-in for dsh-hands.service`],
  ]
}

export function status(paths: DaemonPaths): string[] {
  const install = loadInstall(paths.installYaml)
  if (install.role !== 'site') return ['This install is a brain (no role: site in install.yaml).']
  const files = linkFiles(paths)
  const key = existsSync(files.key) ? fingerprint(publicOf(readFileSync(files.key, 'utf8'))) : 'missing'
  const live = existsSync(files.status) ? JSON.parse(readFileSync(files.status, 'utf8')) as { state: string, since: string, detail: string } : null
  return [
    `Site ${install.site.name} of ${install.site.brain}; key ${key}; epoch seen ${install.site.epochSeen}.`,
    live === null ? 'The site link has not run yet.' : `Link: ${live.state} since ${live.since}: ${live.detail}`,
    ...Object.entries(install.site.folders).map(([name, f]) => `- ${name}: ${f.path} (${f.access === 'write' ? 'direct allowed' : 'copy only'})`),
  ]
}

/** `daemon site rotate`: a new key, sent over the live link signed by the old one. */
export function rotate(paths: DaemonPaths): string[] {
  readSite(paths)
  const next = newSiteKey()
  writeSecret(linkFiles(paths).nextKey, next.privatePem)
  return [`New key ${fingerprint(next.publicKey)} is ready. The running site link sends it to the brain within a minute; the old key is revoked when the new one first connects.`]
}

/** `daemon site leave`: the role back to brain; the key is deleted. The brain's owner should also /site revoke it. */
export function leave(paths: DaemonPaths): string[] {
  const site = readSite(paths)
  writeInstall(paths, { role: 'brain', brain: {} })
  const files = linkFiles(paths)
  rmSync(files.key, { force: true })
  rmSync(files.nextKey, { force: true })
  return [`Left ${site.brain}. Restart the stack: this install is a brain again (a sealed os.db stays sealed; import a bundle to use it). On the brain, /site revoke ${site.name}.`]
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

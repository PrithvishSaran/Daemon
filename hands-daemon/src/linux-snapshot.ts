import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { type AclEntry, type LinuxBaseline, type LinuxPath, type LinuxSnapshot, UNIT_PROPERTIES } from './linux-audit.ts'

/**
 * Collects the Linux audit's snapshot as the service user, read-only: `getent`, `id`,
 * `stat`, `getfacl` and `systemctl show`. Anything that cannot be read is recorded as unreadable,
 * which the audit counts as a failure.
 */

export const UNIT_FILE = '/etc/systemd/system/dsh-hands.service'
export const RULE_FILE = '/etc/nftables.d/dsh-hands.nft'
export const BASELINE_FILE = '/etc/dsh-hands/baseline.json'

export function linuxTargets(home = homedir()): { secrets: string[], protected: string[] } {
  return {
    secrets: [home, join(home, '.dsh'), join(home, '.dsh', '.credentials.yaml'), join(home, '.daemon'), join(home, '.daemon', 'os', 'os.db'), join(home, '.daemon', 'learn', 'eval'), join(home, '.codex')],
    protected: ['/opt/daemonapp', dirname(dirname(process.execPath))],
  }
}

function run(file: string, args: readonly string[]): string | null {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
  } catch {
    return null
  }
}

/** Named `user:`/`group:` entries of `getfacl -cpn` output; the unnamed ones are the mode bits. */
export function parseGetfacl(text: string): AclEntry[] {
  const out: AclEntry[] = []
  for (const line of text.split('\n')) {
    const m = /^(user|group):(\d+):([rwx-]{3})/.exec(line.trim())
    if (m) out.push({ kind: m[1] as 'user' | 'group', id: Number(m[2]), perms: m[3]!.replaceAll('-', '') })
  }
  return out
}

/** `Key=value` lines of `systemctl show`. */
export function parseShow(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trimEnd()
  }
  return out
}

function pathFacts(path: string): LinuxPath {
  if (!existsSync(path)) return { path, exists: false, mode: 0, uid: -1, gid: -1, acl: [] }
  const st = statSync(path)
  const acl = run('getfacl', ['-cpn', path])
  return { path, exists: true, mode: st.mode & 0o777, uid: st.uid, gid: st.gid, acl: acl === null ? null : parseGetfacl(acl) }
}

function hashOf(file: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

export function takeLinuxSnapshot(targets = linuxTargets(), account = 'dsh-hands'): LinuxSnapshot {
  const passwd = run('getent', ['passwd', account])?.trim().split(':') ?? null
  const groups = run('id', ['-G', account])?.trim().split(/\s+/).map(Number) ?? []
  const show = run('systemctl', ['show', 'dsh-hands.service', '-p', [...Object.keys(UNIT_PROPERTIES), 'InaccessiblePaths'].join(',')])
  let baseline: LinuxBaseline | null = null
  try {
    baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as LinuxBaseline
  } catch {
    baseline = null
  }
  return {
    account: { name: account, exists: passwd !== null, uid: passwd ? Number(passwd[2]) : null, gid: passwd ? Number(passwd[3]) : null, groups },
    secrets: targets.secrets.map(pathFacts),
    protected: targets.protected.map(pathFacts),
    unit: { properties: show === null ? {} : parseShow(show), fileHash: hashOf(UNIT_FILE) },
    ruleHash: hashOf(RULE_FILE),
    baseline,
  }
}

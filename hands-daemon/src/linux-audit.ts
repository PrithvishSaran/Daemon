/**
 * The static half of the boot audit on Linux, run by the kernel as the service
 * user. Pure: the snapshot comes from `linux-snapshot.ts`. Like the Windows audit it fails closed: a
 * path whose mode or ACL cannot be read, a missing baseline or a unit property that differs is a
 * failure; a secret below a listed folder the account cannot enter is out of its reach. The
 * firewall half needs root and is the `dsh-hands-audit.service` one-shot's job; the tripwire is the
 * hands world's `egress` op.
 */

export interface AclEntry {
  readonly kind: 'user' | 'group'
  /** Numeric id; the ACL's owner/group/other entries are the mode bits and are not listed. */
  readonly id: number
  readonly perms: string
}

export interface LinuxPath {
  readonly path: string
  readonly exists: boolean
  readonly mode: number
  readonly uid: number
  readonly gid: number
  /** Named entries, or null when `getfacl` could not read them. */
  readonly acl: readonly AclEntry[] | null
}

export interface LinuxBaseline {
  readonly unitHash: string
  readonly ruleHash: string
  /** Paths the unit must keep inaccessible: the service user's home, the gate's key, every `--hide`. */
  readonly inaccessible: readonly string[]
}

export interface LinuxSnapshot {
  readonly account: { readonly name: string, readonly exists: boolean, readonly uid: number | null, readonly gid: number | null, readonly groups: readonly number[] }
  /** Secret paths and the service user's home above them. */
  readonly secrets: readonly LinuxPath[]
  /** The runtime and the source the hands world runs. */
  readonly protected: readonly LinuxPath[]
  readonly unit: { readonly properties: Readonly<Record<string, string>>, readonly fileHash: string | null }
  readonly ruleHash: string | null
  readonly baseline: LinuxBaseline | null
}

export interface AuditResult {
  readonly ok: boolean
  readonly failures: string[]
}

/** What `systemctl show dsh-hands.service` must say; `InaccessiblePaths` is checked against the baseline. */
export const UNIT_PROPERTIES: Readonly<Record<string, string>> = {
  User: 'dsh-hands',
  NoNewPrivileges: 'yes',
  ProtectSystem: 'strict',
  PrivateTmp: 'yes',
  ProtectProc: 'invisible',
  CapabilityBoundingSet: '',
}

const R = 4
const W = 2
const X = 1
const WORD: Readonly<Record<number, string>> = { [R]: 'readable', [W]: 'writable', [X]: 'enterable' }
const LETTER: Readonly<Record<number, string>> = { [R]: 'r', [W]: 'w', [X]: 'x' }

/** How the account gets `bit` on `path` (owner, other, its group, an ACL entry), or null. */
function grants(path: LinuxPath, uid: number, gid: number, bit: number): string | null {
  if (path.uid === uid) return 'owned by the account'
  if ((path.mode & bit) !== 0) return `${WORD[bit]} by others`
  if (path.gid === gid && (path.mode & (bit << 3)) !== 0) return `${WORD[bit]} by the account's group`
  const entry = path.acl?.find(e => ((e.kind === 'user' && e.id === uid) || (e.kind === 'group' && e.id === gid)) && e.perms.includes(LETTER[bit]!))
  return entry === undefined ? null : `${WORD[bit]} through an ACL entry for the account`
}

/** The grant store keeps its own mode (0600) even behind the closed home. */
const OWN_MODE = /\/\.credentials\.yaml$/

/** A listed folder the account cannot enter shuts it out of everything below it (the 0700 home). */
function behindClosed(path: LinuxPath, all: readonly LinuxPath[], uid: number, gid: number): boolean {
  if (OWN_MODE.test(path.path)) return false
  return all.some(p => p !== path && p.exists && p.acl !== null && path.path.startsWith(`${p.path.replace(/\/+$/, '')}/`) && grants(p, uid, gid, X) === null)
}

/** `InaccessiblePaths=-/home/daemon /etc/dsh-hands/gate`: the `-` prefix only makes a missing path non-fatal. */
export function inaccessibleOf(value: string | undefined): string[] {
  return (value ?? '').split(/\s+/).filter(Boolean).map(p => p.replace(/^-/, ''))
}

export function linuxAudit(s: LinuxSnapshot): AuditResult {
  const failures: string[] = []
  const { account } = s
  if (!account.exists || account.uid === null || account.gid === null) return { ok: false, failures: [`the account ${account.name} does not exist`] }
  const { uid, gid } = account
  const others = account.groups.filter(g => g !== gid)
  if (others.length > 0) failures.push(`${account.name} is in groups other than its own (${others.join(', ')})`)

  for (const path of s.secrets) {
    if (!path.exists) continue
    if (path.acl === null) {
      failures.push(`the ACL of ${path.path} could not be read`)
      continue
    }
    const why = grants(path, uid, gid, R)
    if (why !== null && !behindClosed(path, s.secrets, uid, gid)) failures.push(`${path.path} is ${why}`)
  }
  for (const path of s.protected) {
    if (!path.exists) {
      failures.push(`${path.path} is missing`)
      continue
    }
    if (path.acl === null) {
      failures.push(`the ACL of ${path.path} could not be read`)
      continue
    }
    const why = grants(path, uid, gid, W)
    if (why !== null) failures.push(`${path.path} is ${why}`)
  }

  if (s.baseline === null) {
    failures.push('no install baseline (/etc/dsh-hands/baseline.json)')
    return { ok: false, failures }
  }
  if (s.unit.fileHash === null) failures.push('the unit dsh-hands.service is not installed')
  else if (s.unit.fileHash !== s.baseline.unitHash) failures.push('the unit file dsh-hands.service changed since the install')
  if (s.ruleHash !== s.baseline.ruleHash) failures.push(s.ruleHash === null ? 'the egress rule file is missing' : 'the egress rule file changed since the install')
  for (const [name, want] of Object.entries(UNIT_PROPERTIES)) {
    const have = s.unit.properties[name]
    if (have === undefined || have.trim() !== want) failures.push(`the unit's ${name} is "${have ?? 'unset'}", not "${want}"`)
  }
  const hidden = new Set(inaccessibleOf(s.unit.properties.InaccessiblePaths))
  for (const path of s.baseline.inaccessible) {
    if (!hidden.has(path)) failures.push(`the unit no longer hides ${path} (InaccessiblePaths)`)
  }
  return { ok: failures.length === 0, failures }
}

/**
 * The boot audit: before any worker starts, check that the worker principal
 * cannot read a secret path, cannot write the runtime or source it would run, and that PATH has not
 * changed since the install. It fails closed: any doubt (account missing, path unreadable, baseline
 * missing) means workers do not start. Pure: the snapshot comes from `scripts/acl-snapshot.ps1`.
 */

export interface AclEntry {
  readonly identity: string
  readonly sid: string
  /** `FileSystemRights` as an unsigned 32-bit mask. */
  readonly rights: number
  readonly type: 'Allow' | 'Deny'
}

export interface PathAcl {
  readonly path: string
  readonly exists: boolean
  readonly entries: readonly AclEntry[]
}

export interface AuditSnapshot {
  readonly account: { readonly name: string, readonly exists: boolean, readonly sid: string | null, readonly groupSids: readonly string[] }
  readonly secrets: readonly PathAcl[]
  readonly protected: readonly PathAcl[]
  readonly path: { readonly current: string, readonly baseline: string | null }
}

export interface AuditResult {
  readonly ok: boolean
  readonly failures: string[]
}

/**
 * Groups every standard local account is in without being listed as a member: Everyone,
 * Authenticated Users, Users, Interactive, Batch (a task logon), Local account, Local.
 */
export const IMPLICIT_GROUPS = ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4', 'S-1-5-3', 'S-1-5-113', 'S-1-2-0'] as const

const READ_DATA = 0x1
const WRITE_DATA = 0x2
const APPEND_DATA = 0x4
const DELETE_CHILD = 0x40
const DELETE = 0x10000
const CHANGE_PERMISSIONS = 0x40000
const TAKE_OWNERSHIP = 0x80000
const GENERIC_ALL = 0x10000000
const GENERIC_WRITE = 0x40000000
const GENERIC_READ = 0x80000000
const GENERIC_EXECUTE = 0x20000000
const FILE_GENERIC_READ = 0x120089
const FILE_GENERIC_WRITE = 0x120116
const FILE_GENERIC_EXECUTE = 0x1200a0
const FILE_ALL_ACCESS = 0x1f01ff

/** Specific rights only: an entry's generic bits are mapped onto these before the comparison. Deleting is writing. */
const READS = READ_DATA
const WRITES = WRITE_DATA | APPEND_DATA | DELETE_CHILD | DELETE | CHANGE_PERMISSIONS | TAKE_OWNERSHIP

export function bootAudit(snapshot: AuditSnapshot): AuditResult {
  const failures: string[] = []
  const { account } = snapshot
  if (!account.exists || account.sid === null) {
    failures.push(`worker account ${account.name} does not exist (the elevated install has not run)`)
  }
  const principals = new Set<string>([...(account.sid ? [account.sid] : []), ...account.groupSids, ...IMPLICIT_GROUPS])

  for (const acl of snapshot.secrets) {
    if (!acl.exists) continue
    for (const entry of grants(acl, principals, READS)) {
      failures.push(`${entry.identity} (${entry.sid}) can read secret path ${acl.path}`)
    }
  }
  for (const acl of snapshot.protected) {
    if (!acl.exists) {
      failures.push(`protected folder ${acl.path} is missing`)
      continue
    }
    for (const entry of grants(acl, principals, WRITES)) {
      failures.push(`${entry.identity} (${entry.sid}) can write protected folder ${acl.path}`)
    }
  }
  if (snapshot.path.baseline === null) failures.push('no PATH baseline recorded at install')
  else if (normalizePath(snapshot.path.current) !== normalizePath(snapshot.path.baseline)) failures.push('the machine PATH changed since the install')

  return { ok: failures.length === 0, failures }
}

/**
 * Allow entries for any of `principals` with any bit of `mask`, unless a Deny for the same principal covers it.
 * Generic bits are compared as the file rights they map to: a folder that inherits the drive root's ACL carries an
 * inherit-only GENERIC_WRITE entry for Authenticated Users, which a Deny of the specific write rights covers.
 */
function grants(acl: PathAcl, principals: ReadonlySet<string>, mask: number): AclEntry[] {
  const denied = acl.entries.filter(e => e.type === 'Deny' && principals.has(e.sid)).reduce((m, e) => (m | fileRights(e.rights)) >>> 0, 0)
  return acl.entries.filter(e => e.type === 'Allow' && principals.has(e.sid) && ((fileRights(e.rights) & mask & ~denied) >>> 0) !== 0)
}

/** `rights` with its generic bits replaced by the file rights they map to (FILE_GENERIC_*, FILE_ALL_ACCESS). */
function fileRights(rights: number): number {
  let mapped = rights & ~(GENERIC_ALL | GENERIC_WRITE | GENERIC_READ | GENERIC_EXECUTE)
  if (rights & GENERIC_READ) mapped |= FILE_GENERIC_READ
  if (rights & GENERIC_WRITE) mapped |= FILE_GENERIC_WRITE
  if (rights & GENERIC_EXECUTE) mapped |= FILE_GENERIC_EXECUTE
  if (rights & GENERIC_ALL) mapped |= FILE_ALL_ACCESS
  return mapped >>> 0
}

/** Separators, case and trailing backslashes do not count; nor does the BOM Windows PowerShell 5.1 writes with `-Encoding utf8`. */
function normalizePath(path: string): string {
  return path.replace(/^\uFEFF/, '').split(';').map(p => p.trim().replace(/\\+$/, '').toLowerCase()).filter(Boolean).join(';')
}

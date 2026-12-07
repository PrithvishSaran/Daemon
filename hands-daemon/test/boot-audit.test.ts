import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type AuditSnapshot, bootAudit } from '../src/boot-audit.ts'
import { defaultTargets, takeSnapshot } from '../src/snapshot.ts'

const HANDS = 'S-1-5-21-1-2-3-1009'
const TEST_GROUP = 'S-1-5-21-1-2-3-1010'
const OWNER = 'S-1-5-21-1-2-3-1001'
const READ_AND_EXECUTE = 0x1200a9
const MODIFY = 0x1301bf
const FULL = 0x1f01ff

/** A clean install: owner-only secrets, admin-only runtime writes, PATH as recorded. */
function clean(): AuditSnapshot {
  const ownerOnly = (path: string) => ({ path, exists: true, entries: [
    { identity: 'NT AUTHORITY\\SYSTEM', sid: 'S-1-5-18', rights: FULL, type: 'Allow' as const },
    { identity: 'BUILTIN\\Administrators', sid: 'S-1-5-32-544', rights: FULL, type: 'Allow' as const },
    { identity: 'LAPTOP\\owner', sid: OWNER, rights: FULL, type: 'Allow' as const },
  ] })
  return {
    account: { name: 'dsh-hands', exists: true, sid: HANDS, groupSids: ['S-1-5-32-545', TEST_GROUP] },
    secrets: [ownerOnly('C:\\Users\\owner\\.dsh'), ownerOnly('C:\\Users\\owner\\.daemon\\os\\os.db')],
    protected: [{ path: 'C:\\Program Files\\daemon\\runtime', exists: true, entries: [
      { identity: 'BUILTIN\\Administrators', sid: 'S-1-5-32-544', rights: FULL, type: 'Allow' },
      { identity: 'BUILTIN\\Users', sid: 'S-1-5-32-545', rights: READ_AND_EXECUTE, type: 'Allow' },
    ] }],
    path: { current: 'C:\\Windows\\system32;C:\\Windows', baseline: 'C:\\Windows\\System32\\;C:\\Windows' },
  }
}

describe('boot audit (fails closed)', () => {
  it('a clean install passes', () => {
    expect(bootAudit(clean())).toEqual({ ok: true, failures: [] })
  })

  it('a read grant on a secret path to any group dsh-hands is in fails the audit', () => {
    const snapshot = clean()
    const leaky = { ...snapshot, secrets: [{ ...snapshot.secrets[0]!, entries: [...snapshot.secrets[0]!.entries, { identity: 'LAPTOP\\testers', sid: TEST_GROUP, rights: READ_AND_EXECUTE, type: 'Allow' as const }] }] }
    expect(bootAudit(leaky).failures).toEqual(['LAPTOP\\testers (S-1-5-21-1-2-3-1010) can read secret path C:\\Users\\owner\\.dsh'])
  })

  it('implicit groups count (Authenticated Users), generic rights count, and a matching Deny cancels a grant', () => {
    const snapshot = clean()
    const withGeneric = { ...snapshot, secrets: [{ ...snapshot.secrets[0]!, entries: [{ identity: 'NT AUTHORITY\\Authenticated Users', sid: 'S-1-5-11', rights: 0x80000000, type: 'Allow' as const }] }] }
    expect(bootAudit(withGeneric).ok).toBe(false)
    const denied = { ...withGeneric, secrets: [{ ...withGeneric.secrets[0]!, entries: [...withGeneric.secrets[0]!.entries, { identity: 'NT AUTHORITY\\Authenticated Users', sid: 'S-1-5-11', rights: 0x80000000, type: 'Deny' as const }] }] }
    expect(bootAudit(denied).ok).toBe(true)
  })

  it('a read-only offered folder at the top of a drive fails until it is closed to other accounts', () => {
    const snapshot = clean()
    const folder = defaultTargets('C:\\Users\\owner', { code: { path: 'C:\\deepseek\\daemon', access: 'read' }, live: { path: 'C:\\deepseek\\live', access: 'write' } }).protected
    expect(folder.slice(3)).toEqual(['C:\\deepseek\\daemon'])
    // What C:\ hands down: Modify for Authenticated Users, plus an inherit-only GENERIC_WRITE template for children.
    const driveRoot = [
      { identity: 'BUILTIN\\Users', sid: 'S-1-5-32-545', rights: READ_AND_EXECUTE, type: 'Allow' as const },
      { identity: 'NT AUTHORITY\\Authenticated Users', sid: 'S-1-5-11', rights: MODIFY, type: 'Allow' as const },
      { identity: 'NT AUTHORITY\\Authenticated Users', sid: 'S-1-5-11', rights: 0xe0010000, type: 'Allow' as const },
    ]
    const open = { ...snapshot, protected: [{ path: 'C:\\deepseek\\daemon', exists: true, entries: driveRoot }] }
    expect(bootAudit(open).failures).toEqual([
      'NT AUTHORITY\\Authenticated Users (S-1-5-11) can write protected folder C:\\deepseek\\daemon',
      'NT AUTHORITY\\Authenticated Users (S-1-5-11) can write protected folder C:\\deepseek\\daemon',
    ])
    // icacls /deny "dsh-hands:(OI)(CI)(WD,AD,WEA,WA,DC,WDAC,WO)", the line daemon site offer prints, leaves DELETE.
    const deny = { identity: 'LAPTOP\\dsh-hands', sid: HANDS, rights: 0xc0156, type: 'Deny' as const }
    expect(bootAudit({ ...snapshot, protected: [{ path: 'C:\\deepseek\\daemon', exists: true, entries: [deny, ...driveRoot] }] }).ok).toBe(false)
    // What closeToOthers leaves: the owner's Full control and Users' read; Authenticated Users gone.
    const closed = [{ identity: 'LAPTOP\\owner', sid: OWNER, rights: FULL, type: 'Allow' as const }, driveRoot[0]!, deny]
    expect(bootAudit({ ...snapshot, protected: [{ path: 'C:\\deepseek\\daemon', exists: true, entries: closed }] })).toEqual({ ok: true, failures: [] })
  })

  it('a writable runtime, a missing account, a missing folder or a changed PATH each fail it', () => {
    const snapshot = clean()
    const writable = { ...snapshot, protected: [{ ...snapshot.protected[0]!, entries: [{ identity: 'BUILTIN\\Users', sid: 'S-1-5-32-545', rights: MODIFY, type: 'Allow' as const }] }] }
    expect(bootAudit(writable).failures).toEqual(['BUILTIN\\Users (S-1-5-32-545) can write protected folder C:\\Program Files\\daemon\\runtime'])
    expect(bootAudit({ ...snapshot, account: { name: 'dsh-hands', exists: false, sid: null, groupSids: [] } }).failures[0]).toMatch(/does not exist/)
    expect(bootAudit({ ...snapshot, protected: [{ path: 'C:\\x', exists: false, entries: [] }] }).failures).toEqual(['protected folder C:\\x is missing'])
    expect(bootAudit({ ...snapshot, path: { current: 'C:\\evil;C:\\Windows', baseline: 'C:\\Windows' } }).failures).toEqual(['the machine PATH changed since the install'])
    expect(bootAudit({ ...snapshot, path: { current: 'C:\\Windows', baseline: null } }).failures).toEqual(['no PATH baseline recorded at install'])
    expect(bootAudit({ ...snapshot, path: { current: 'C:\\Windows', baseline: '\uFEFFC:\\Windows' } }).failures).toEqual([])
  })
})

describe.runIf(process.platform === 'win32')('on this machine (read-only)', () => {
  it('the owner profile secrets grant no read to Everyone, Users or Authenticated Users; without the install the audit fails closed', () => {
    const snapshot = takeSnapshot()
    const dsh = snapshot.secrets.find(s => s.path === defaultTargets().secrets[0])!
    expect(dsh.exists).toBe(true)
    const broad = dsh.entries.filter(e => e.type === 'Allow' && ['S-1-1-0', 'S-1-5-32-545', 'S-1-5-11'].includes(e.sid))
    expect(broad).toEqual([])
    const result = bootAudit(snapshot)
    if (!snapshot.account.exists) {
      expect(result.ok).toBe(false)
      expect(result.failures[0]).toBe('worker account dsh-hands does not exist (the elevated install has not run)')
    }
  })

  it('the install script without -Apply only describes the change', () => {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const accountCount = () => execFileSync(powershell, ['-NoProfile', '-Command', "@(Get-LocalUser -Name 'dsh-hands' -ErrorAction SilentlyContinue).Count"], { encoding: 'utf8' }).trim()
    const before = accountCount()
    const out = execFileSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, '..', 'scripts', 'install-hands.ps1')], { encoding: 'utf8' })
    expect(out).toContain('DRY RUN: the elevated install would make these changes (nothing changed):')
    expect(out).toMatch(/2\. Firewall .*block outbound for dsh-hands's SID to 0\.0\.0\.0-126\.255\.255\.255, 128\.0\.0\.0-255\.255\.255\.255/)
    expect(out).toMatch(/3\. Data +C:\\ProgramData\\dsh-hands\\\{sessions,daemon\}: protected DACL/)
    expect(out).toMatch(/C:\\ProgramData\\dsh-hands\\profiles: .*: Modify, dsh-hands: Read/)
    expect(out).toMatch(/6\. Hands task +grant dsh-hands 'Log on as a batch job', register 'daemon-hands' as dsh-hands at startup: .*main\.ts --harness .* --root C:\\ProgramData\\dsh-hands/)
    expect(accountCount()).toBe(before)
  }, 30_000) // three Windows PowerShell 5.1 starts: over vitest's 5 s default when the suite loads the machine
})

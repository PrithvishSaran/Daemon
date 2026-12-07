import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { closeToOthers } from '../src/acl.ts'

const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/** The folder's entries as `sid type rights inherited`, and whether it still inherits. */
function acl(path: string): { protected: boolean, entries: string[] } {
  const script = `$a = Get-Acl -LiteralPath '${path}'; $a.AreAccessRulesProtected; $a.Access | ForEach-Object { "$($_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value) $($_.AccessControlType) $($_.IsInherited)" }`
  const [first, ...entries] = execFileSync(powershell, ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim().split(/\r?\n/)
  return { protected: first === 'True', entries }
}

describe.runIf(process.platform === 'win32')('a read-only offer on Windows', () => {
  it('is closed to other accounts: no inheritance, the owner keeps Full control, Authenticated Users and Everyone are gone, files too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-acl-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'a.ts'), 'a')
    // What a folder at the top of a drive inherits.
    execFileSync('icacls', [dir, '/grant', '*S-1-5-11:(OI)(CI)M', '*S-1-1-0:(OI)(CI)RX', '/Q'])
    expect(acl(join(dir, 'src', 'a.ts')).entries.some(e => e.startsWith('S-1-5-11 Allow'))).toBe(true)

    expect(closeToOthers(dir)).toEqual([expect.stringMatching(/^Closed .* to other accounts/)])
    const top = acl(dir)
    expect(top.protected).toBe(true)
    expect(top.entries.filter(e => /^S-1-5-11 |^S-1-1-0 /.test(e))).toEqual([])
    const owner = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim().split(',').at(-1)!.replaceAll('"', '')
    expect(top.entries).toContain(`${owner} Allow False`)
    expect(acl(join(dir, 'src', 'a.ts')).entries.filter(e => /^S-1-5-11 |^S-1-1-0 /.test(e))).toEqual([])
    // A second offer of the same folder changes nothing and does not fail.
    closeToOthers(dir)
    expect(acl(dir)).toEqual(top)
  }, 30_000)
})

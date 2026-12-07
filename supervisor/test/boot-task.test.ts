import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Only -DryRun is ever run here: registering the real task needs the owner's approval and elevation.
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const script = join(import.meta.dirname, '..', 'scripts', 'boot-task.ps1')

function dryRun(...args: string[]): string {
  return execFileSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-DryRun', ...args], { encoding: 'utf8' })
}

describe.runIf(process.platform === 'win32')('boot task script (dry run)', () => {
  it('describes an S4U boot task that runs the supervisor with restart on failure, and changes nothing', () => {
    const out = dryRun('-NodePath', process.execPath, '-TaskName', 'daemon-supervisor-dryrun-test')
    expect(out).toContain('DRY RUN: would register')
    expect(out).toMatch(/LogonType:\s+S4U/)
    expect(out).toMatch(/Trigger:\s+AtStartup/)
    expect(out).toMatch(/Execute:\s+.*node\.exe ".*supervisor\\src\\main\.ts"/)
    expect(out).toMatch(/Restart:\s+every PT1M, up to 999 times/)
    expect(out).toMatch(/RunLevel:\s+Limited/)
    expect(out).toMatch(/Instances:\s+IgnoreNew/)
    const registered = execFileSync(powershell, ['-NoProfile', '-Command', "@(Get-ScheduledTask -TaskName 'daemon-supervisor-dryrun-test' -ErrorAction SilentlyContinue).Count"], { encoding: 'utf8' })
    expect(registered.trim()).toBe('0')
  })

  it('fails on a missing node path before doing anything', () => {
    expect(() => dryRun('-NodePath', 'C:\\nope\\node.exe')).toThrow(/Node not found/)
  })
})

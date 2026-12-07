import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { grantWorker, revokeWorker } from '../src/grant.ts'

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-grant-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(dir, '.git', 'config'), '')
  return dir
}

function recorder() {
  const calls: string[] = []
  return { calls, run: (tool: string, args: readonly string[]) => { calls.push([tool.split(/[\\/]/).at(-1), ...args].join(' ')) } }
}

describe('the worker principal\'s access to an offered folder', () => {
  it('Windows: read grants RX and denies every write right but DELETE; write grants M and keeps .git/hooks and .git/config out', () => {
    const dir = repo()
    const read = recorder()
    expect(grantWorker(dir, false, 'win32', read.run)).toEqual({ ok: true })
    expect(read.calls).toEqual([
      `icacls.exe ${dir} /grant dsh-hands:(OI)(CI)RX /Q`,
      `icacls.exe ${dir} /deny dsh-hands:(OI)(CI)(WD,AD,WEA,WA,DC,WDAC,WO) /Q`,
    ])
    const write = recorder()
    grantWorker(dir, true, 'win32', write.run)
    expect(write.calls).toEqual([
      `icacls.exe ${dir} /grant dsh-hands:(OI)(CI)M /Q`,
      `icacls.exe ${join(dir, '.git', 'hooks')} /deny dsh-hands:(OI)(CI)W /Q`,
      `icacls.exe ${join(dir, '.git', 'config')} /deny dsh-hands:W /Q`,
    ])
    const revoke = recorder()
    revokeWorker(dir, 'win32', revoke.run)
    expect(revoke.calls).toEqual([dir, join(dir, '.git', 'hooks'), join(dir, '.git', 'config')].map(p => `icacls.exe ${p} /remove dsh-hands /Q`))
  })

  it('Linux: setfacl with a default entry; write keeps .git/hooks and .git/config read-only', () => {
    const dir = repo()
    const write = recorder()
    grantWorker(dir, true, 'linux', write.run)
    expect(write.calls).toEqual([
      `setfacl -R -m u:dsh-hands:rwX ${dir}`,
      `setfacl -R -d -m u:dsh-hands:rwX ${dir}`,
      `setfacl -R -m u:dsh-hands:rX ${join(dir, '.git', 'hooks')} ${join(dir, '.git', 'config')}`,
    ])
  })

  it('a refused change comes back as the tool\'s first error line, not a throw', () => {
    const failing = (): void => { throw Object.assign(new Error('Command failed'), { stderr: 'dsh-hands: No mapping between account names and security IDs was done.\r\nSuccessfully processed 0 files' }) }
    expect(grantWorker(repo(), false, 'win32', failing)).toEqual({ ok: false, reason: 'dsh-hands: No mapping between account names and security IDs was done.' })
  })
})

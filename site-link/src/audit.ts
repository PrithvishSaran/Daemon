import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { Audit } from './link.ts'

/**
 * This machine's worker-principal audit, read from the hands daemon's own audit CLI (`--json`), the
 * same answer the brain's `boot-audit` self-watch reads. Not installed, not designed
 * for this platform, or failing: the site lends no hands.
 */
export function runAudit(nodePath: string = process.execPath): Promise<Audit> {
  const cli = join(import.meta.dirname, '..', '..', 'hands-daemon', 'src', 'audit-cli.ts')
  return new Promise((resolve) => {
    execFile(nodePath, [cli, '--json'], { timeout: 120_000, windowsHide: true }, (_error, stdout) => {
      resolve(readAudit(String(stdout)))
    })
  })
}

export function readAudit(output: string): Audit {
  let answer: { designed?: boolean, installed?: boolean, ok?: boolean, failures?: string[] }
  try {
    answer = JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as typeof answer
  } catch {
    return { installed: false, ok: false, detail: 'the audit gave no answer' }
  }
  if (answer.designed === false) return { installed: false, ok: false, detail: 'no worker principal is designed on this platform yet' }
  if (answer.installed !== true) return { installed: false, ok: false, detail: 'the worker principal is not installed' }
  if (answer.ok !== true) return { installed: true, ok: false, detail: (answer.failures ?? []).join('; ').slice(0, 280) || 'the audit failed' }
  return { installed: true, ok: true, detail: 'pass' }
}

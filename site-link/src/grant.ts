import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The worker principal's access to an offered folder, set by the owner
 * at offer time. The folder's owner may always change its DACL, so no elevation is needed for a
 * folder they own; when a change is refused, the offer prints the commands for an administrator.
 */

export const WORKER = 'dsh-hands'

/** Runs one tool; throws with its stderr when it fails. */
export type Run = (tool: string, args: readonly string[]) => void

export function runTool(tool: string, args: readonly string[]): void {
  execFileSync(tool, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
}

/** `icacls` by full path: a tool of the same name earlier on PATH (Git, MSYS) takes other switches. */
function icacls(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe')
}

/**
 * Read: list and read only, and every write right but DELETE denied (a DELETE deny breaks the
 * copy-mode clone, `W` includes SYNCHRONIZE and would break reads). Write: modify, with `.git/hooks`
 * and `.git/config` kept out of the worker's reach.
 */
export function grantWorker(path: string, write: boolean, platform: NodeJS.Platform = process.platform, run: Run = runTool): { ok: true } | { ok: false, reason: string } {
  try {
    if (platform === 'win32') {
      run(icacls(), [path, '/grant', `${WORKER}:(OI)(CI)${write ? 'M' : 'RX'}`, '/Q'])
      if (!write) run(icacls(), [path, '/deny', `${WORKER}:(OI)(CI)(WD,AD,WEA,WA,DC,WDAC,WO)`, '/Q'])
      if (write && existsSync(join(path, '.git', 'hooks'))) run(icacls(), [join(path, '.git', 'hooks'), '/deny', `${WORKER}:(OI)(CI)W`, '/Q'])
      if (write && existsSync(join(path, '.git', 'config'))) run(icacls(), [join(path, '.git', 'config'), '/deny', `${WORKER}:W`, '/Q'])
    } else {
      const perm = write ? 'rwX' : 'rX'
      run('setfacl', ['-R', '-m', `u:${WORKER}:${perm}`, path])
      run('setfacl', ['-R', '-d', '-m', `u:${WORKER}:${perm}`, path])
      const git = [join(path, '.git', 'hooks'), join(path, '.git', 'config')].filter(p => existsSync(p))
      if (write && git.length > 0) run('setfacl', ['-R', '-m', `u:${WORKER}:rX`, ...git])
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: firstLine(error) }
  }
}

/** Removes every entry naming the worker principal, grants and denies, from the folder and its `.git` exceptions. */
export function revokeWorker(path: string, platform: NodeJS.Platform = process.platform, run: Run = runTool): { ok: true } | { ok: false, reason: string } {
  try {
    if (platform === 'win32') {
      for (const p of [path, join(path, '.git', 'hooks'), join(path, '.git', 'config')].filter(p => existsSync(p))) run(icacls(), [p, '/remove', WORKER, '/Q'])
    } else {
      run('setfacl', ['-R', '-x', `u:${WORKER}`, path])
      run('setfacl', ['-R', '-d', '-x', `u:${WORKER}`, path])
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: firstLine(error) }
  }
}

function firstLine(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr
  const text = typeof stderr === 'string' && stderr.trim() !== '' ? stderr : error instanceof Error ? error.message : String(error)
  return text.trim().split(/\r?\n/)[0]!.slice(0, 200)
}

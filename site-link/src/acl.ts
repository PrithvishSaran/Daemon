import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

/** Authenticated Users and Everyone: the groups a folder at the top of a drive lets modify it. */
const BROAD_GROUPS = ['*S-1-5-11', '*S-1-1-0']

/**
 * Closes a read-only offered folder to other accounts on Windows: its inherited entries become its own,
 * the owner keeps Full control (which dsh's sandbox needs to grant itself write), and Authenticated Users and
 * Everyone lose theirs. A folder at the top of a drive otherwise lets every account, the worker principal
 * included, modify and delete the owner's files; a deny cannot close delete (Git for Windows opens with DELETE).
 * Runs as the owner, who may always change the folder's DACL. Returns what it did, for the offer's lines.
 */
export function closeToOthers(path: string): string[] {
  if (process.platform !== 'win32') return []
  // System32 by full path: a whoami from Git or MSYS earlier on PATH takes no Windows switches.
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const owner = execFileSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).trim().split(',').at(-1)!.replaceAll('"', '')
  const icacls = (...args: string[]) => execFileSync(join(system32, 'icacls.exe'), [path, ...args, '/Q'], { encoding: 'utf8', windowsHide: true })
  icacls('/inheritance:d')
  icacls('/grant', `*${owner}:(OI)(CI)F`)
  icacls('/remove:g', ...BROAD_GROUPS)
  return [`Closed ${path} to other accounts: it no longer inherits its parent's entries, you keep Full control, and Authenticated Users and Everyone have no access.`]
}

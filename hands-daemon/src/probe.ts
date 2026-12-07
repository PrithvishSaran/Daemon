import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { release } from 'node:os'
import { delimiter, extname, join } from 'node:path'
import { type ToolsProbe, VERSION } from '@daemon/contract'
import { powershellPath } from './exec.ts'

/**
 * The `tools` probe: fixed templates only. A name is resolved on this world's PATH by
 * looking at files, never by running it; only tools on the built-in list, all known to answer
 * `--version` harmlessly, are then run that way, with a 3 s limit each. The shell that runs
 * contract checks (`exec.ts`) is measured the same way. Nothing here takes a command line.
 */

/** Tools a worker commonly reaches for; each answers `--version` without side effects. */
export const BUILT_IN_TOOLS = [
  'git', 'node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'pip', 'uv', 'cargo', 'rustc', 'go',
  'gcc', 'clang', 'cmake', 'make', 'ninja', 'java', 'dotnet', 'docker', 'pwsh', 'gh',
] as const

const VERSIONABLE: ReadonlySet<string> = new Set(BUILT_IN_TOOLS)
const VERSION_SECONDS = 3

export async function probeTools(extra: readonly string[]): Promise<ToolsProbe> {
  const names = [...new Set([...BUILT_IN_TOOLS, ...extra])]
  const tools = await Promise.all(names.map(async (name) => {
    const path = resolveOnPath(name)
    if (path === null) return { name, present: false, version: null, path: null }
    return { name, present: true, version: VERSIONABLE.has(name) ? await versionOf(path, ['--version']) : null, path }
  }))
  return {
    os: { platform: process.platform, release: release().slice(0, 40), arch: process.arch },
    shells: [await checksShell()],
    tools,
  }
}

async function checksShell(): Promise<ToolsProbe['shells'][number]> {
  if (process.platform !== 'win32') return { name: 'sh', version: null, role: 'checks' }
  return { name: 'powershell', version: await versionOf(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()']), role: 'checks' }
}

/** The first file on PATH that is `name` with one of the executable extensions, or null. */
export function resolveOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext.toLowerCase())
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch {
        // An unreadable PATH entry is not this tool.
      }
    }
  }
  return null
}

/** Runs the resolved file with fixed arguments and reads a version number from its output, or null. */
function versionOf(path: string, args: readonly string[]): Promise<string | null> {
  const script = ['.cmd', '.bat'].includes(extname(path).toLowerCase())
  const [file, argv] = script
    // `/s` strips one outer pair of quotes, so the quoted path keeps its own.
    ? [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${path}" ${args.join(' ')}"`]] as const
    : [path, args] as const
  return new Promise((resolve) => {
    execFile(file, argv, { timeout: VERSION_SECONDS * 1000, windowsHide: true, windowsVerbatimArguments: script, maxBuffer: 64 * 1024 }, (_error, stdout, stderr) => {
      resolve(parseVersion(`${String(stdout)}\n${String(stderr)}`))
    })
  })
}

export function parseVersion(output: string): string | null {
  const match = /\d+\.\d+(?:\.\d+)?[0-9A-Za-z.+-]*/.exec(output)
  if (!match) return null
  const version = match[0].slice(0, 32).replace(/[.+-]+$/, '')
  return VERSION.test(version) ? version : null
}

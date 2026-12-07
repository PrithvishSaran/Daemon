import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { type LegObservation, type LimitClass, TOOL_NAME } from '@daemon/contract'

/**
 * Reading a leg's outcomes: the host reads the worker's dsh session log
 * by code and reports three things to the kernel, which decides what becomes a fact. Shell lines
 * that finished cleanly, error classes from a fixed table, and the names of tools the shell could
 * not find. The error text itself never leaves this function.
 *
 * dsh's log carries no shell exit code (a failing `pwsh` run is not `isError`), so a line counts as
 * clean only when its output also shows none of the usual failure markers.
 */

const SHELL_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash', 'shell', 'powershell'])
const FAILURE = /\bnot ok \d|# fail [1-9]|EPERM|npm ERR!|ELIFECYCLE|error TS\d|\bFAIL\b|[Ee]xit code [1-9]|is not recognized|command not found|Exception|[Ee]rror:/

const LIMITS: ReadonlyArray<[LimitClass, RegExp]> = [
  ['child-process-refused', /spawn(?:Sync)? \S* ?EPERM|\bspawn EPERM\b/],
  ['write-outside-workspace', /sandbox: file access denied/i],
  ['egress-refused', /403[^\n]{0,60}(?:proxy|CONNECT)|(?:proxy|tunneling socket)[^\n]{0,80}\b403\b/i],
]
const MISSING: readonly RegExp[] = [
  /The term '([^']{1,60})' is not recognized as (?:the )?name of a cmdlet/g,
  /(?:^|\n)(?:\S+: )?([A-Za-z0-9._+-]{1,40}): command not found/g,
  /spawn ([A-Za-z0-9._+-]{1,40}) ENOENT/g,
]

interface SessionEvent {
  readonly type: string
  readonly time?: number
  readonly data: Record<string, unknown>
}

/** `<homes>/<ticket>/sessions/<workspace>/<dshSessionId>/session.v4.jsonl.zstd`, or null. */
export function legLogPath(homesDir: string, ticketId: string, dshSessionId: string): string | null {
  const root = join(homesDir, ticketId, 'sessions')
  if (!existsSync(root)) return null
  for (const workspace of readdirSync(root)) {
    const path = join(root, workspace, dshSessionId, 'session.v4.jsonl.zstd')
    if (existsSync(path)) return path
  }
  return null
}

export function readLog(path: string): SessionEvent[] {
  return zstdDecompressSync(readFileSync(path)).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as SessionEvent)
}

export function observeSession(events: readonly SessionEvent[]): LegObservation {
  const calls = new Map<string, { name: string, line: string | null, time: number }>()
  const commands: LegObservation['commands'] = []
  const limits = new Set<LimitClass>()
  const missing = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call') {
      const name = String(event.data.name)
      calls.set(String(event.data.callId), { name, line: SHELL_TOOLS.has(name) ? commandLine(event.data.arguments) : null, time: event.time ?? 0 })
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = event.data.message as { toolCallId?: string, content?: Array<{ type: string, text?: string }>, isError?: boolean } | undefined
    const call = calls.get(String(message?.toolCallId))
    const text = (message?.content ?? []).filter(c => c.type === 'text').map(c => c.text ?? '').join('\n')
    for (const [limit, pattern] of LIMITS) if (pattern.test(text)) limits.add(limit)
    for (const pattern of MISSING) {
      for (const match of text.matchAll(pattern)) {
        const tool = toolName(match[1]!)
        if (tool !== null) missing.add(tool)
      }
    }
    if (call?.line != null && message?.isError !== true && !FAILURE.test(text) && commands.length < 200) {
      commands.push({ line: call.line, ms: Math.max(0, (event.time ?? call.time) - call.time) })
    }
  }
  return { commands, limits: [...limits], missing: [...missing].slice(0, 20) }
}

/** A single-line shell command of at most 200 characters, or null. */
function commandLine(raw: unknown): string | null {
  let args: unknown = raw
  if (typeof raw === 'string') {
    try {
      args = JSON.parse(raw)
    } catch {
      return null
    }
  }
  const command = (args as { command?: unknown } | null)?.command
  if (typeof command !== 'string') return null
  const line = command.trim()
  return line.length > 0 && line.length <= 200 && !line.includes('\n') ? line : null
}

/** `C:\x\pwsh.exe` or `pwsh` → `pwsh`; anything that is not a plain tool name → null. */
function toolName(raw: string): string | null {
  const name = basename(raw.trim().replaceAll('\\', '/')).toLowerCase()
  const bare = name.slice(0, name.length - extname(name).length) || name
  return TOOL_NAME.test(bare) ? bare : null
}

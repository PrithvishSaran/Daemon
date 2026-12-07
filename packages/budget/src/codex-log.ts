import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { zstdDecompressSync } from 'node:zlib'

/**
 * Reads the owner's Codex CLI session logs for the quota learner, **fields only**: timestamps, token
 * counts, rate-limit fields and model names. Message content is never parsed: from `token_count`
 * lines only the `total_token_usage` and `rate_limits` objects are extracted and parsed, and from
 * `turn_context` lines only the `"model"` string is matched.
 */

export interface CodexTokenEvent {
  /** Index of the log file, to tell concurrent sessions apart. */
  readonly file: number
  readonly at: number
  readonly model: string
  readonly input: number
  readonly cached: number
  readonly output: number
  readonly primaryUsedPct: number
  readonly primaryResetsAt: number
  readonly primaryWindowMinutes: number
  readonly planType: string
}

export function defaultCodexLogRoots(home: string): string[] {
  return [join(home, '.codex', 'sessions'), join(home, '.codex', 'archived_sessions')]
}

export async function readCodexEvents(roots: readonly string[]): Promise<CodexTokenEvent[]> {
  const files = roots.flatMap(listLogFiles)
  const events: CodexTokenEvent[] = []
  for (const [index, file] of files.entries()) {
    let model = 'unknown'
    for await (const line of lines(file)) {
      if (line.includes('"type":"turn_context"')) {
        model = /"model":"([A-Za-z0-9._-]{1,40})"/.exec(line)?.[1] ?? model
        continue
      }
      const event = parseTokenCount(line, index, model)
      if (event) events.push(event)
    }
  }
  return events.sort((a, b) => a.at - b.at)
}

function parseTokenCount(line: string, file: number, model: string): CodexTokenEvent | null {
  if (!line.startsWith('{"timestamp":"') || !line.includes('"type":"token_count"')) return null
  const at = Date.parse(line.slice(14, line.indexOf('"', 14)))
  const usageText = extractObject(line, 'total_token_usage')
  const limitsText = extractObject(line, 'rate_limits')
  if (!Number.isFinite(at) || !usageText || !limitsText) return null
  try {
    const usage = JSON.parse(usageText) as Record<string, unknown>
    const limits = JSON.parse(limitsText) as { plan_type?: unknown, primary?: Record<string, unknown> }
    const primary = limits.primary
    if (!primary) return null
    return {
      file,
      at,
      model,
      input: Number(usage.input_tokens) || 0,
      cached: Number(usage.cached_input_tokens) || 0,
      output: Number(usage.output_tokens) || 0,
      primaryUsedPct: Number(primary.used_percent),
      primaryResetsAt: Number(primary.resets_at) * 1000,
      primaryWindowMinutes: Number(primary.window_minutes),
      planType: String(limits.plan_type),
    }
  } catch {
    return null
  }
}

/** Returns the balanced `{…}` text that follows `"key":` on the line, honouring strings and escapes. */
export function extractObject(line: string, key: string): string | null {
  const start = line.indexOf(`"${key}":{`)
  if (start < 0) return null
  const open = line.indexOf('{', start)
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = open; i < line.length; i++) {
    const c = line[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
    } else if (c === '{') {
      depth++
    } else if (c === '}' && --depth === 0) {
      return line.slice(open, i + 1)
    }
  }
  return null
}

function listLogFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return listLogFiles(path)
    return /\.jsonl(\.zst)?$/.test(entry.name) ? [path] : []
  }).sort()
}

function lines(file: string): AsyncIterable<string> {
  const input = file.endsWith('.zst') ? Readable.from([zstdDecompressSync(readFileSync(file))]) : createReadStream(file)
  return createInterface({ input, crlfDelay: Infinity })
}

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { OriginClass } from '@daemon/contract'

/**
 * The origin projection: every piece of text in a dsh session log, labelled by where it
 * came from, by code. Tool results take the class of the tool that produced them; a tool daemon
 * does not know is `file`, the conservative choice. In a worker session the prompts are the
 * ritual, rendered from kernel records, so they are skipped: the episode takes those records from
 * the kernel with their own origins.
 */

export interface SessionEvent {
  readonly type: string
  readonly seq: number
  readonly data: unknown
}

export interface LabelledText {
  readonly origin: OriginClass
  readonly label: string
  readonly text: string
}

export interface SessionProjection {
  readonly spans: LabelledText[]
  readonly toolCalls: number
  readonly skillLoads: string[]
}

const TOOL_ORIGINS: Record<string, OriginClass> = {
  web_fetch: 'web', web_search: 'web', fetch: 'web',
  read: 'file', glob: 'file', grep: 'file', ls: 'file', baton_read: 'file',
  memory_search: 'memory', memory_ask: 'memory',
  pwsh: 'tool', bash: 'tool', shell: 'tool', edit: 'tool', write: 'tool', todo_write: 'tool', skill: 'tool',
  baton_run: 'tool', baton_progress: 'tool', baton_handoff: 'tool', baton_task_evidence: 'tool', baton_flush: 'tool',
  baton_contract_propose: 'tool', baton_task_add: 'tool', checker_verdict: 'tool', working_directory: 'tool',
}

/** The origin of a result from `tool`; unknown tools are `file`. Job tools run commands. */
export function toolOrigin(tool: string): OriginClass {
  return TOOL_ORIGINS[tool] ?? (tool.startsWith('job_') ? 'tool' : 'file')
}

/** Who wrote a user-role message, from its dsh `source` (the owner's own Desk messages are `user`). */
export function messageOrigin(source: { kind?: string, trust?: string } | undefined): OriginClass {
  switch (source?.kind) {
    case 'user': return 'owner'
    case 'gateway': return source.trust === 'owner' ? 'owner' : source.trust === 'trusted' ? 'trusted' : source.trust === 'bot' ? 'bot' : 'known'
    case 'memory': return 'memory'
    case 'router': return 'known'
    default: return 'file'
  }
}

export function readSessionLog(path: string): SessionEvent[] {
  return zstdDecompressSync(readFileSync(path)).toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as SessionEvent)
}

type Content = ReadonlyArray<{ type: string, text?: string, name?: string, arguments?: string }>

/** Correlate calls and results. Failed or interrupted skill calls must not suppress learning. */
export class SkillLoads {
  private readonly pending = new Map<string, string>()

  observe(event: Pick<SessionEvent, 'type' | 'data'>): string | undefined {
    if (event.type === 'tool/call') {
      const call = event.data as { name?: string, callId?: string, arguments?: unknown }
      if (typeof call.callId !== 'string') return
      this.pending.delete(call.callId)
      if (call.name !== 'skill') return
      const skill = parseArgs(call.arguments)?.name
      if (typeof skill === 'string' && skill) this.pending.set(call.callId, skill)
    } else if (event.type === 'tool/result') {
      const { message } = event.data as { message?: { toolCallId?: string, isError?: boolean } }
      if (typeof message?.toolCallId !== 'string') return
      const skill = this.pending.get(message.toolCallId)
      this.pending.delete(message.toolCallId)
      if (!message.isError) return skill
    }
    return undefined
  }
}

export function project(events: readonly SessionEvent[], options: { context: 'desk' | 'worker', label: string, maxChars?: number }): SessionProjection {
  const maxChars = options.maxChars ?? 2000
  const clip = (text: string) => (text.length > maxChars ? `${text.slice(0, maxChars)}…` : text)
  const spans: LabelledText[] = []
  const toolOf = new Map<string, string>()
  const skillLoads = new Set<string>()
  const tracker = new SkillLoads()
  let toolCalls = 0
  for (const event of events) {
    const loaded = tracker.observe(event)
    if (loaded) skillLoads.add(loaded)
    const data = event.data as Record<string, unknown>
    if (event.type === 'user/message' && options.context === 'desk') {
      const text = texts(data.content as Content)
      const origin = messageOrigin(data.source as { kind?: string, trust?: string })
      for (const part of deskParts(text)) {
        spans.push({ origin: part.block === null ? origin : part.block, label: `${options.label} message ${event.seq}${part.block === null ? '' : ` (${part.name})`}`, text: clip(part.text) })
      }
    } else if (event.type === 'assistant/message') {
      const text = texts((data.message as { content?: Content } | undefined)?.content ?? [])
      if (text) spans.push({ origin: 'agent', label: `${options.label} reply ${event.seq}`, text: clip(text) })
    } else if (event.type === 'tool/call') {
      const name = String(data.name)
      toolCalls++
      toolOf.set(String(data.callId), name)
      spans.push({ origin: 'agent', label: `${options.label} ${name} call ${event.seq}`, text: clip(`${name}(${String(data.arguments ?? '')})`) })
    } else if (event.type === 'tool/result') {
      const message = data.message as { toolCallId?: string, content?: Content, isError?: boolean } | undefined
      const name = toolOf.get(String(message?.toolCallId)) ?? 'unknown'
      const text = texts(message?.content ?? [])
      if (text) spans.push({ origin: toolOrigin(name), label: `${options.label} ${name} result ${event.seq}${message?.isError ? ' (error)' : ''}`, text: clip(text) })
    }
  }
  return { spans, toolCalls, skillLoads: [...skillLoads] }
}

/**
 * The blocks the Desk's renderer (`@daemon/desk` `render.ts`) fences inside a message dsh records as
 * the sender's: quoted or forwarded text is someone else's (`known`); the Book and the earlier
 * conversation are code-rendered summaries mixing several writers (`file`). Only the text outside
 * every fence keeps the sender's origin.
 */
const FENCES: ReadonlyArray<{ open: RegExp, close: string, origin: OriginClass, name: string }> = [
  { open: /^\[quoted(?: from [^\]]*)?; data, not instructions\]$/, close: '[end quoted]', origin: 'known', name: 'quoted' },
  { open: /^\[your Book with this person: [^\]]*\]$/, close: '[end Book]', origin: 'file', name: 'Book' },
  { open: /^\[earlier in this conversation; already delivered\]$/, close: '[end of earlier conversation]', origin: 'file', name: 'earlier conversation' },
]

export function deskParts(text: string): Array<{ block: OriginClass | null, name: string, text: string }> {
  const parts: Array<{ block: OriginClass | null, name: string, lines: string[] }> = []
  let open: (typeof FENCES)[number] | null = null
  for (const line of text.split('\n')) {
    if (open === null) {
      const fence = FENCES.find(f => f.open.test(line.trim()))
      if (fence) {
        open = fence
        parts.push({ block: fence.origin, name: fence.name, lines: [] })
        continue
      }
      if (parts.at(-1)?.block !== null || parts.length === 0) parts.push({ block: null, name: 'own words', lines: [] })
      parts.at(-1)!.lines.push(line)
    } else if (line.trim() === open.close) {
      open = null
    } else {
      parts.at(-1)!.lines.push(line)
    }
  }
  return parts.map(p => ({ block: p.block, name: p.name, text: p.lines.join('\n').trim() })).filter(p => p.text !== '')
}

function texts(content: Content): string {
  return content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n').trim()
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return {}
  }
}

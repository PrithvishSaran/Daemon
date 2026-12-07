import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ChromeUnavailable } from './site-chrome.ts'

/**
 * Which of the owner's computers a chat works on. Several can be linked at once (a Windows laptop, a
 * Linux desktop…), and daemon may run on one of them itself; each chat keeps to one, so two chats can drive two computers at the same time
 * without crossing. A chat is tied to a computer when the owner picks one (the + menu, or the agent
 * after asking them) or on its first use when only one is linked. The ties outlive restarts.
 */

export interface LinkedMachine {
  readonly name: string
  readonly platform: string | null
  /** The computer daemon itself runs on (installed on the owner's PC), reached without a link. */
  readonly here?: boolean
}

/** Several computers are linked and nothing says which one this chat means: the agent asks the owner. */
export class MachineQuestion extends ChromeUnavailable {
  constructor(machines: readonly LinkedMachine[]) {
    super([
      `Several of the owner's computers are linked: ${machines.map(describe).join(', ')}.`,
      'Ask the owner which one this chat should use, then call browser_session_open with machine set to its name (browser "chrome" for their own Chrome there).',
    ].join(' '))
  }
}

const PLATFORM_WORDS: Record<string, string> = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }

export function describe(machine: LinkedMachine): string {
  const platform = machine.platform === null ? undefined : PLATFORM_WORDS[machine.platform] ?? machine.platform
  const words = [platform, machine.here === true ? 'where daemon runs' : undefined].filter(w => w !== undefined)
  return words.length === 0 ? machine.name : `${machine.name} (${words.join(', ')})`
}

/** At most this many chats are remembered; the oldest go first. */
const MAX_CHATS = 500

export class MachineChoice {
  private readonly file: string
  private readonly linked: () => Promise<LinkedMachine[]>
  private readonly fixed: string | null
  /** Chat id to machine name, oldest first. */
  private readonly chats: Map<string, string>

  /** `fixed` is the browser settings' `chromeSite`: every chat uses that computer. */
  constructor(deps: { file: string, linked: () => Promise<LinkedMachine[]>, fixed?: string | null }) {
    this.file = deps.file
    this.linked = deps.linked
    this.fixed = deps.fixed ?? null
    this.chats = new Map(read(deps.file))
  }

  /** The computer this chat is tied to, if any. */
  of(chat: string): string | null {
    return this.chats.get(chat) ?? null
  }

  /** Ties a chat to a computer (null unties it). */
  set(chat: string, machine: string | null): void {
    this.chats.delete(chat)
    if (machine !== null) this.chats.set(chat, machine)
    while (this.chats.size > MAX_CHATS) this.chats.delete(this.chats.keys().next().value!)
    write(this.file, this.chats)
  }

  /** The owner's computers linked right now. */
  machines(): Promise<LinkedMachine[]> {
    return this.linked()
  }

  /**
   * The computer for a call: the chat's own, else the fixed one, else the only one linked. Throws
   * ChromeUnavailable: quiet when none is linked, a MachineQuestion when several are and nothing
   * says which, and in words when the chat's computer is not linked right now (never another one).
   */
  async pick(chat: string | null, chosen: string | null = null): Promise<string> {
    const wanted = chosen ?? (chat === null ? null : this.of(chat)) ?? this.fixed
    const linked = await this.linked().catch(() => { throw new ChromeUnavailable('daemon could not ask its kernel which computers are linked.', true) })
    if (wanted !== null) {
      if (linked.some(m => m.name === wanted)) return wanted
      throw new ChromeUnavailable(linked.length === 0 && chosen === null ? 'No other computer is linked to daemon right now.' : `${wanted} is not linked right now.`, linked.length === 0 && chosen === null)
    }
    if (linked.length === 0) throw new ChromeUnavailable('No other computer is linked to daemon right now.', true)
    if (linked.length > 1) throw new MachineQuestion(linked)
    return linked[0]!.name
  }
}

function read(file: string): Array<[string, string]> {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  } catch {
    return []
  }
}

function write(file: string, chats: Map<string, string>): void {
  mkdirSync(dirname(file), { recursive: true })
  const pending = `${file}.tmp`
  writeFileSync(pending, JSON.stringify(Object.fromEntries(chats)), { mode: 0o600 })
  renameSync(pending, file)
}

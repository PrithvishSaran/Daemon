import type { DatabaseSync } from 'node:sqlite'
import type { KernelClient } from '@daemon/core'
import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'
import { tool } from './tool.ts'

/**
 * The Desk's side of the Book: the view a fresh session starts with, and the two
 * tools that change it. The kernel scopes both tools to the Person who sent the current message.
 */

/** The Book view is at most ~800 tokens. */
const VIEW_MAX_CHARS = 3200
const VIEW_MAX_ENTRIES = 25

export interface BookLine {
  readonly entryId: string
  readonly kind: 'agent-owes' | 'person-owes' | 'owed-to-person' | 'decision'
  readonly what: string
  readonly counterparty: string | null
  readonly quote: string
  readonly dueAt: string | null
}

/** Open entries of one Person, soonest due first, then newest. */
export function openEntries(db: DatabaseSync, personId: string): BookLine[] {
  return db.prepare(`
    SELECT entry_id, kind, what, counterparty, quote, due_at FROM book_entries
    WHERE person_id = ? AND status = 'open'
    ORDER BY due_at IS NULL, due_at, created_at DESC LIMIT ?
  `).all(personId, VIEW_MAX_ENTRIES).map(row => ({
    entryId: String(row.entry_id),
    kind: row.kind as BookLine['kind'],
    what: String(row.what),
    counterparty: row.counterparty === null ? null : String(row.counterparty),
    quote: String(row.quote),
    dueAt: row.due_at === null ? null : String(row.due_at),
  }))
}

/** One line per entry, within the view budget. */
export function renderBook(lines: readonly BookLine[]): string[] {
  const out: string[] = []
  let chars = 0
  for (const line of lines) {
    const due = line.dueAt ? ` · due ${line.dueAt.replace('T', ' ')}` : ''
    const text = `- ${line.entryId} · ${label(line)}: ${line.what}${due} · they said: "${line.quote}"`
    chars += text.length
    if (chars > VIEW_MAX_CHARS) break
    out.push(text)
  }
  return out
}

function label(line: BookLine): string {
  switch (line.kind) {
    case 'agent-owes': return 'you owe them'
    case 'person-owes': return line.counterparty ? `they owe ${line.counterparty}` : 'they owe'
    case 'owed-to-person': return `${line.counterparty ?? 'someone'} owes them`
    case 'decision': return 'decided'
  }
}

const ENTRY_ID = { type: 'string', pattern: '^b_[0-9a-f]{12}$', description: 'The entry id from the Book view, e.g. b_0123456789ab' }

export function bookTools(kernel: KernelClient, current: () => CurrentMessage | undefined): RawTool[] {
  return [
    tool('book_note', 'Add a fact to an open Book entry of the person you are talking with (e.g. a detail they just gave about it).',
      { entryId: ENTRY_ID, text: { type: 'string', description: 'The note, in a sentence.' } }, ['entryId', 'text'],
      async (args, m) => {
        await kernel.call('book.note', { triggerId: m.triggerId, entryId: String(args.entryId), text: String(args.text) })
        return { noted: true }
      }, current),
    tool('book_close', 'Close an open Book entry of the person you are talking with, once it is done or they drop it.',
      { entryId: ENTRY_ID, note: { type: 'string', description: 'Optional: how it ended.' } }, ['entryId'],
      async (args, m) => {
        await kernel.call('book.close', { triggerId: m.triggerId, entryId: String(args.entryId), ...(args.note ? { note: String(args.note) } : {}) })
        return { closed: true }
      }, current),
  ]
}

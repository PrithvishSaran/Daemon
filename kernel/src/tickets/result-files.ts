import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ZipTooLarge, zipFolder } from '@daemon/core'

/**
 * What a delivered Ticket made, packed for the owner: work done from scratch on this machine goes
 * out as one `.zip` beside the result message, so a server install still hands the files over (chat
 * apps on a phone included). An attached folder's result stays a branch or a patch; work on
 * another machine, or too big to attach, is named instead (the app's Runs page downloads the latter).
 */

export interface ResultFiles {
  readonly attachments: ReadonlyArray<{ readonly path: string, readonly name: string }>
  /** The "Result: …" words for the message, or null when there is nothing to say. */
  readonly note: string | null
  /** Why packing failed; a failure never holds the result back. */
  readonly error?: string
}

const NONE: ResultFiles = { attachments: [], note: null }
/** Read at most this much before giving up on attaching (the kernel zips in-line). */
const MAX_INPUT_BYTES = 25 * 1_048_576
/** Under every chat platform's upload limit (Discord's is the smallest, 10 MB). */
const MAX_ATTACH_BYTES = 8 * 1_048_576

export function resultFiles(input: {
  readonly ticketId: string
  readonly title: string
  readonly attached: string | null
  readonly local: boolean
  readonly workDir: string
  readonly outDir: string
  /** Files to leave out: the sent files the work did not change (the owner has them already). */
  readonly skip?: (name: string, path: string) => boolean
}): ResultFiles {
  if (input.attached !== null || !input.local || !existsSync(input.workDir)) return NONE
  const later = "download them from the Runs page in daemon's app"
  let zip: ReturnType<typeof zipFolder>
  try {
    zip = zipFolder(input.workDir, { maxBytes: MAX_INPUT_BYTES, ...input.skip === undefined ? {} : { skip: input.skip } })
  } catch (error) {
    if (error instanceof ZipTooLarge) return { attachments: [], note: `its files are too big to attach; ${later}` }
    return { ...NONE, error: String(error).slice(0, 300) }
  }
  if (zip.files === 0) return NONE
  if (zip.bytes.length > MAX_ATTACH_BYTES) return { attachments: [], note: `${zip.files} files, too big to attach; ${later}` }
  const name = `${input.title.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'daemon-work'}.zip`
  const path = join(input.outDir, `${input.ticketId}-${Date.now()}.zip`)
  try {
    mkdirSync(input.outDir, { recursive: true })
    writeFileSync(path, zip.bytes)
  } catch (error) {
    return { ...NONE, error: String(error).slice(0, 300) }
  }
  return { attachments: [{ path, name }], note: `${name} attached (${zip.files} file${zip.files === 1 ? '' : 's'})` }
}

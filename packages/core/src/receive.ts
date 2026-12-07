import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReceivedFile } from '@daemon/contract'

/**
 * Files people send with a chat message, saved where the kernel accepts them from (`<os>/received`).
 * Each message gets its own folder; a file is fetched only from its platform's own file hosts, never
 * followed through a redirect, and kept to a size cap. What could not be saved still says why, so
 * the Desk can tell the sender.
 */

export interface SentAttachment {
  readonly name: string
  readonly bytes: number
  readonly url: string
  readonly mediaType?: string
}

export const MAX_RECEIVED_FILES = 10

export async function receiveFiles(input: {
  dir: string
  /** One folder per message, e.g. `discord-<message id>`. */
  folder: string
  files: readonly SentAttachment[]
  hosts: readonly string[]
  maxBytes: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}): Promise<ReceivedFile[]> {
  const out: ReceivedFile[] = []
  const taken = new Set<string>()
  for (const file of input.files.slice(0, MAX_RECEIVED_FILES)) {
    const name = unique(safeName(file.name), taken)
    const base = { name, bytes: file.bytes, ...file.mediaType === undefined ? {} : { mediaType: file.mediaType.slice(0, 100) } }
    if (file.bytes > input.maxBytes) {
      out.push({ ...base, note: `not saved: larger than ${Math.round(input.maxBytes / 1_048_576)} MB` })
      continue
    }
    try {
      const url = new URL(file.url)
      if (url.protocol !== 'https:' || !input.hosts.includes(url.hostname)) throw new Error(`not from ${input.hosts.join(' or ')}`)
      const res = await (input.fetchImpl ?? fetch)(url, { redirect: 'error', signal: input.signal ?? AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.length > input.maxBytes) throw new Error(`larger than ${Math.round(input.maxBytes / 1_048_576)} MB`)
      const dir = join(input.dir, input.folder)
      mkdirSync(dir, { recursive: true })
      const path = join(dir, name)
      writeFileSync(path, bytes)
      out.push({ ...base, bytes: bytes.length, path })
    } catch (error) {
      out.push({ ...base, note: `not saved: ${(error instanceof Error ? error.message : String(error)).slice(0, 120)}` })
    }
  }
  if (out.every(f => f.path === undefined)) rmSync(join(input.dir, input.folder), { recursive: true, force: true })
  return out
}

/** A leaf name safe on every platform: no folders, no control or reserved characters, never empty. */
export function safeName(name: string): string {
  const leaf = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1)
  const clean = leaf.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120)
  return clean === '' ? 'file' : /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `_${clean}` : clean
}

function unique(name: string, taken: Set<string>): string {
  let candidate = name
  const dot = name.lastIndexOf('.')
  for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = dot > 0 ? `${name.slice(0, dot)}-${i}${name.slice(dot)}` : `${name}-${i}`
  taken.add(candidate.toLowerCase())
  return candidate
}

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_BYTES = 5 * 1_048_576

export type Audit = (kind: string, data: Record<string, unknown>) => void

/** One JSON line per thing worth reviewing later: sessions, logins, blocked connections. Never page content. */
export function fileAudit(file: string): Audit {
  mkdirSync(dirname(file), { recursive: true })
  return (kind, data) => {
    try {
      if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), kind, ...data })}\n`, { mode: 0o600 })
    } catch {
      // A full disk must not take the browser down with it.
    }
  }
}

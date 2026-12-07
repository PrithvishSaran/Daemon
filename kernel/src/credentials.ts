import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { Document, parse, parseDocument } from 'yaml'

/**
 * Reads a key from the owner's dsh credential store (`refs: { NAME: value }`), falling back to the
 * process environment, the same order dsh uses. The kernel only reads the store, so it never
 * competes with dsh's writes, and it re-reads on every call, so a rotated token applies at once.
 * The value is returned to the caller and never logged.
 */
export function readCredential(storePath: string, name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (existsSync(storePath)) {
    const doc = parse(readFileSync(storePath, 'utf8')) as { refs?: Record<string, unknown> } | null
    const stored = doc?.refs?.[name]
    if (typeof stored === 'string' && stored.length > 0) return stored
  }
  const fromEnv = env[name]
  return fromEnv && fromEnv.length > 0 ? fromEnv : undefined
}

/** A resolver for one credential that throws a message naming the key (never its value) when unset. */
export function credentialResolver(storePath: string, name: string): () => string {
  return () => {
    const value = readCredential(storePath, name)
    if (!value) throw new Error(`${name} is not set in ${storePath} or the environment`)
    return value
  }
}

const REF_NAME = /^[A-Z_][A-Z0-9_]*$/

/**
 * Sets keys in the dsh credential store the way dsh's own `credentials-local` writer does: under its
 * cross-process writer lock (`<file>.lock`), read-modify-write of the `refs` section only (records,
 * other keys and comments kept), `version: 1` stamped, an atomic owner-only replace. dsh's watcher
 * then sees the new value. A store still in the pre-`refs` flat layout is refused: dsh migrates it
 * at its next start, and writing beside it would lose that migration.
 */
export async function writeCredentials(storePath: string, values: Readonly<Record<string, string>>): Promise<void> {
  for (const [name, value] of Object.entries(values)) {
    if (!REF_NAME.test(name) || value.length === 0) throw new Error(`a credential needs an upper-case name and a value (${name})`)
  }
  await mkdir(dirname(storePath), { recursive: true, mode: 0o700 })
  await withFileLock(storePath, async () => {
    const text = await readFile(storePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    const document = text === undefined ? new Document({}) : parseDocument(text, { intAsBigInt: true })
    if (document.errors.length > 0) throw new Error(`${storePath} is not valid YAML; fix it before saving a token`)
    const top = document.toJS() as Record<string, unknown> | null
    const foreign = Object.keys(top ?? {}).filter(k => k !== 'version' && k !== 'refs' && k !== 'records')
    if (foreign.length > 0 && top?.refs === undefined) throw new Error(`${storePath} is in dsh's old flat layout; start dsh once so it migrates the file, then try again`)
    document.setIn(['version'], 1)
    for (const [name, value] of Object.entries(values)) document.setIn(['refs', name], value)
    await writeFileAtomic(storePath, document.toString(), { mode: 0o600, dirMode: 0o700 })
  }, { waitMs: 30_000 })
}

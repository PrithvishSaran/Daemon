import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/**
 * The host's view of `os.db`: read-only, always. The kernel creates the file and its WAL
 * side files (`-wal`, `-shm`) at boot; this handle never creates or changes anything.
 */
export function openReadOnly(dbPath: string): DatabaseSync {
  if (!existsSync(dbPath)) throw new Error(`os.db not found at ${dbPath}; the kernel creates it on first boot`)
  return new DatabaseSync(dbPath, { readOnly: true })
}

/** Runs one read against a fresh read-only handle and closes it. */
export function withReadOnly<T>(dbPath: string, read: (db: DatabaseSync) => T): T {
  const db = openReadOnly(dbPath)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

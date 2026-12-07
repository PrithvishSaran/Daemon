import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './open-writer.ts'

export interface Migration {
  readonly version: number
  readonly name: string
  readonly sql: string
}

export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations')

/** Reads `NNNN_name.sql` files; versions must run 1, 2, 3, … with no gaps. */
export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const migrations = readdirSync(dir)
    .filter(file => file.endsWith('.sql'))
    .sort()
    .map((file) => {
      const match = /^(\d{4})_([a-z0-9-]+)\.sql$/.exec(file)
      if (!match) throw new Error(`bad migration file name: ${file}`)
      return { version: Number(match[1]), name: match[2]!, sql: readFileSync(join(dir, file), 'utf8') }
    })
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`migration ${m.version} out of sequence (expected ${i + 1})`)
  })
  return migrations
}

/** Applies pending migrations, each in its own transaction. Returns the resulting schema version. */
export function migrate(db: DatabaseSync, migrations: readonly Migration[], now: () => Date = () => new Date()): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)
  const current = schemaVersion(db)
  const latest = migrations.at(-1)?.version ?? 0
  if (current > latest) {
    throw new Error(`os.db schema v${current} is newer than this kernel (v${latest}); refusing to start`)
  }
  for (const m of migrations.filter(m => m.version > current)) {
    transaction(db, () => {
      db.exec(m.sql)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(m.version, m.name, now().toISOString())
    })
  }
  return schemaVersion(db)
}

export function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null }
  return row.v ?? 0
}

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate, schemaVersion } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { DEFAULT_POLICY } from '../src/policy/defaults.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { tempHome } from './helpers.ts'

function freshDb(): DatabaseSync {
  const db = openWriter(tempHome().dbPath)
  migrate(db, loadMigrations())
  return db
}

describe('migrations', () => {
  it('brings a new os.db to the latest version in WAL mode, and re-running is a no-op', () => {
    const db = openWriter(tempHome().dbPath)
    const migrations = loadMigrations()
    expect(migrate(db, migrations)).toBe(migrations.length)
    expect(migrate(db, migrations)).toBe(migrations.length)
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
  })

  it('refuses an os.db newer than the kernel', () => {
    const db = freshDb()
    expect(() => migrate(db, loadMigrations().slice(0, 0))).toThrow(/newer than this kernel/)
  })

  it('rolls back a failing migration and leaves the version unchanged', () => {
    const db = freshDb()
    const bad = [...loadMigrations(), { version: 99, name: 'bad', sql: 'CREATE TABLE ok_part(x); SELECT * FROM missing_table;' }]
    expect(() => migrate(db, bad)).toThrow()
    expect(schemaVersion(db)).toBe(loadMigrations().length)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ok_part'").get()).toBeUndefined()
  })

  it('rejects gaps in the migration sequence', () => {
    const dir = join(tempHome().osHome, 'migrations')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '0001_a.sql'), 'SELECT 1;')
    writeFileSync(join(dir, '0003_c.sql'), 'SELECT 1;')
    expect(() => loadMigrations(dir)).toThrow(/out of sequence/)
  })
})

describe('ledger', () => {
  it('appends in order and lists by kind', () => {
    const ledger = new Ledger(freshDb())
    const a = ledger.append({ kind: 'kernel.boot', actor: 'kernel', data: { pid: 1 } })
    const b = ledger.append({ kind: 'test.event', actor: 'test', subject: 'x' })
    expect(b.seq).toBeGreaterThan(a.seq)
    expect(ledger.list({ kind: 'test.event' })).toMatchObject([{ kind: 'test.event', subject: 'x', data: null }])
  })

  it('is append-only: updates and deletes are refused by the schema', () => {
    const db = freshDb()
    new Ledger(db).append({ kind: 'kernel.boot', actor: 'kernel' })
    expect(() => db.exec("UPDATE ledger SET actor = 'x'")).toThrow(/append-only/)
    expect(() => db.exec('DELETE FROM ledger')).toThrow(/append-only/)
  })

  it('rejects a malformed kind and oversized data', () => {
    const ledger = new Ledger(freshDb())
    expect(() => ledger.append({ kind: 'Bad Kind', actor: 'x' })).toThrow()
    expect(() => ledger.append({ kind: 'big', actor: 'x', data: { s: 'x'.repeat(20_000) } })).toThrow(/too large/)
  })
})

describe('policy store', () => {
  it('seeds revision 1 with the owner defaults: Terra default, Sol demanding, no caps', () => {
    const db = freshDb()
    const store = new PolicyStore(db, new Ledger(db))
    store.ensureSeeded()
    store.ensureSeeded()
    const current = store.current()
    expect(current.revision).toBe(1)
    expect(current.policy.routes.default.model).toBe('gpt-6.1-terra')
    expect(current.policy.routes.demanding.model).toBe('gpt-6.1-sol')
    expect(Object.values(current.policy.caps).every(cap => cap === null)).toBe(true)
  })

  it('makes each edit a new revision, records it in the ledger, and keeps old revisions', () => {
    const db = freshDb()
    const ledger = new Ledger(db)
    const store = new PolicyStore(db, ledger)
    store.ensureSeeded()
    const edited = { ...DEFAULT_POLICY, routes: { ...DEFAULT_POLICY.routes, roles: { checker: 'demanding' as const } } }
    expect(store.propose(edited, 'owner', 'checker on Sol')).toBe(2)
    expect(store.current().policy.routes.roles.checker).toBe('demanding')
    expect(store.get(1).policy.routes.roles).toEqual({})
    expect(ledger.list({ kind: 'policy.revision' }).map(e => e.subject)).toEqual(['policy:1', 'policy:2'])
  })

  it('rejects an invalid policy and refuses to rewrite a revision', () => {
    const db = freshDb()
    const store = new PolicyStore(db, new Ledger(db))
    store.ensureSeeded()
    const bad = { ...DEFAULT_POLICY, caps: { ...DEFAULT_POLICY.caps, dailyGlobalPct: -1 } }
    expect(() => store.propose(bad, 'owner', 'bad')).toThrow()
    expect(store.current().revision).toBe(1)
    expect(() => db.exec("UPDATE policy_revisions SET author = 'x'")).toThrow(/immutable/)
  })
})

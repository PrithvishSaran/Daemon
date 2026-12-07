import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { applyPolicyInbox, deepMerge } from '../src/policy/inbox.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { tempHome } from './helpers.ts'

function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const store = new PolicyStore(db, ledger)
  store.ensureSeeded()
  mkdirSync(join(paths.osHome, 'policy'), { recursive: true })
  return { paths, store, ledger, pending: join(paths.osHome, 'policy', 'pending.yaml') }
}

describe('policy inbox', () => {
  it('merges a partial Policy onto the current revision and records a new revision', () => {
    const { paths, store, ledger, pending } = setup()
    writeFileSync(pending, 'routes:\n  default: { provider: anthropic, model: claude-x }\n  roles: { checker: demanding }\n')
    expect(applyPolicyInbox(paths.osHome, store, ledger, new Date())).toBe(2)
    const current = store.current()
    expect(current.author).toBe('owner-file')
    expect(current.policy.routes.default).toEqual({ provider: 'anthropic', model: 'claude-x', effort: 'medium' })
    expect(current.policy.routes.demanding.model).toBe('gpt-6.1-sol')
    expect(current.policy.routes.roles).toEqual({ checker: 'demanding' })
    expect(existsSync(pending)).toBe(false)
    expect(readdirSync(join(paths.osHome, 'policy'))).toEqual(['applied-2.yaml'])
  })

  it('rejects an invalid change, keeps the current revision, and says why in the ledger', () => {
    const { paths, store, ledger, pending } = setup()
    writeFileSync(pending, 'caps: { dailyGlobalPct: -5 }\n')
    expect(applyPolicyInbox(paths.osHome, store, ledger, new Date('2026-11-07T10:00:00Z'))).toBeNull()
    expect(store.current().revision).toBe(1)
    expect(readdirSync(join(paths.osHome, 'policy'))).toEqual(['rejected-2026-11-07T10-00-00.000Z.yaml'])
    expect(ledger.list({ kind: 'policy.rejected' })).toHaveLength(1)
  })

  it('does nothing without a pending file', () => {
    const { paths, store, ledger } = setup()
    expect(applyPolicyInbox(paths.osHome, store, ledger, new Date())).toBeNull()
  })

  it('deepMerge merges objects and replaces everything else', () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, d: [1] }, { a: { c: 3 }, d: [2], e: null })).toEqual({ a: { b: 1, c: 3 }, d: [2], e: null })
  })
})

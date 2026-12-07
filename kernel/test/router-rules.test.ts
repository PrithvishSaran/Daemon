import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RuleSchema } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { RulesFile, rulesFor, sourceMatches } from '../src/router/rules.ts'
import { tempHome } from './helpers.ts'

const rule = (id: string, over: Record<string, unknown> = {}) => RuleSchema.parse({ id, description: `rule ${id}`, scope: 'look only', ...over })
const at = (over: Partial<Parameters<typeof sourceMatches>[1]> = {}) => ({ platform: 'slack', chatId: 'C123', title: '#ops', webhook: null, ...over })

describe('rule sources', () => {
  it('match a platform, a chat id or title (with wildcards), or a webhook hook', () => {
    expect(sourceMatches('slack', at())).toBe(true)
    expect(sourceMatches('slack:#ops', at())).toBe(true)
    expect(sourceMatches('slack:#OPS', at())).toBe(true)
    expect(sourceMatches('slack:C123', at())).toBe(true)
    expect(sourceMatches('slack:#dev', at())).toBe(false)
    expect(sourceMatches('telegram:#ops', at())).toBe(false)
    expect(sourceMatches('github:deepseek/*', at({ platform: 'github', chatId: 'deepseek/harness', title: null }))).toBe(true)
    expect(sourceMatches('github:deepseek/*', at({ platform: 'github', chatId: 'other/harness', title: null }))).toBe(false)
    expect(sourceMatches('webhook:dependabot', at({ webhook: 'dependabot' }))).toBe(true)
    expect(sourceMatches('webhook:dependabot', at())).toBe(false)
    expect(sourceMatches('slack:#o.s', at())).toBe(false)
  })

  it('rulesFor keeps rules not off whose sources cover the candidate; no sources means everywhere', () => {
    const rules = [rule('a', { sources: ['slack:#ops'] }), rule('b', { sources: ['telegram'] }), rule('c'), rule('d', { mode: 'off' })]
    expect(rulesFor(rules, at()).map(r => r.id)).toEqual(['a', 'c'])
  })
})

function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const store = new PolicyStore(db, ledger)
  store.ensureSeeded()
  mkdirSync(join(paths.osHome, 'policy'), { recursive: true })
  const path = join(paths.osHome, 'policy', 'rules.yaml')
  return { db, ledger, store, path, file: () => new RulesFile({ path, db, policy: store, ledger }) }
}

const YAML = `- id: ops-incidents
  description: A teammate reports a production outage in #ops.
  sources: [slack:#ops]
  mode: observe
  scope: Investigate and summarise; no writes.
  budget: { weeklyPct: 1.5 }
`

describe('rules.yaml', () => {
  it('compiles into a Policy revision on save, once per content, and survives a restart without recompiling', () => {
    const { store, path, file, db } = setup()
    const rules = file()
    expect(rules.tick()).toBeNull()
    writeFileSync(path, YAML)
    expect(rules.tick()).toBe(2)
    expect(store.current().author).toBe('owner-file')
    expect(store.current().policy.router.rules).toEqual([expect.objectContaining({ id: 'ops-incidents', mode: 'observe', deliverTo: 'owner', ticketClass: 'task' })])
    expect(rules.tick()).toBeNull()

    // A later change by another route (e.g. `/mode`) is not undone by a restart over the same file.
    const current = store.current().policy
    store.propose({ ...current, router: { ...current.router, rules: [{ ...current.router.rules[0]!, mode: 'auto' }] } }, 'owner:chat', '/mode')
    expect(file().tick()).toBeNull()
    expect(store.current().policy.router.rules[0]!.mode).toBe('auto')

    writeFileSync(path, YAML.replace('mode: observe', 'mode: off'))
    utimesSync(path, new Date(), new Date(Date.now() + 5000))
    expect(rules.tick()).toBe(4)
    expect(store.current().policy.router.rules[0]!.mode).toBe('off')
    expect(db.prepare("SELECT value FROM kernel_state WHERE key = 'rules_file_hash'").get()).toBeDefined()
  })

  it('an invalid file changes nothing and is recorded once', () => {
    const { store, path, file, ledger } = setup()
    writeFileSync(path, '- id: Bad Id\n  description: x\n  scope: y\n- id: dup\n')
    const rules = file()
    expect(rules.tick()).toBeNull()
    utimesSync(path, new Date(), new Date(Date.now() + 5000))
    expect(rules.tick()).toBeNull()
    expect(store.current().revision).toBe(1)
    expect(ledger.list({ kind: 'policy.rejected' })).toHaveLength(1)
  })

  it('duplicate rule ids are refused', () => {
    const { store, path, file } = setup()
    writeFileSync(path, `${YAML}${YAML}`)
    expect(file().tick()).toBeNull()
    expect(store.current().policy.router.rules).toEqual([])
  })
})

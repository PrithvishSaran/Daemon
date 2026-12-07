import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { type Rule, RulesSchema } from '@daemon/contract'
import { parse } from 'yaml'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'

/** Where a candidate came from, as rule `sources` see it. */
export interface CandidateSource {
  readonly platform: string
  readonly chatId: string
  readonly title: string | null
  readonly webhook: string | null
}

/**
 * The rules a candidate is judged against: every rule not `off` whose sources cover
 * where it came from. A rule with no sources applies everywhere.
 */
export function rulesFor(rules: readonly Rule[], source: CandidateSource): Rule[] {
  return rules.filter(rule => rule.mode !== 'off' && (rule.sources.length === 0 || rule.sources.some(s => sourceMatches(s, source))))
}

/** `<platform>[:<pattern>]`, `*` a wildcard, matched case-insensitively against the chat id or the title. */
export function sourceMatches(source: string, at: CandidateSource): boolean {
  const colon = source.indexOf(':')
  const platform = colon === -1 ? source : source.slice(0, colon)
  const pattern = colon === -1 ? '' : source.slice(colon + 1)
  if (platform === 'webhook') return at.webhook !== null && (pattern === '' || glob(pattern, at.webhook))
  if (platform !== at.platform) return false
  return pattern === '' || glob(pattern, at.chatId) || (at.title !== null && glob(pattern, at.title))
}

function glob(pattern: string, value: string): boolean {
  const body = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${body}$`, 'i').test(value)
}

/**
 * `<OS_HOME>/policy/rules.yaml`: the owner's rule list, compiled into a new Policy
 * revision when its content changes. The last compiled content's hash is kept in `kernel_state`, so
 * a restart does not undo a later `/mode` change by recompiling an unchanged file. An invalid file
 * changes nothing and is recorded once per content.
 */
export class RulesFile {
  private readonly path: string
  private readonly db: DatabaseSync
  private readonly policy: PolicyStore
  private readonly ledger: Ledger
  private lastMtime = -1

  constructor(deps: { path: string, db: DatabaseSync, policy: PolicyStore, ledger: Ledger }) {
    this.path = deps.path
    this.db = deps.db
    this.policy = deps.policy
    this.ledger = deps.ledger
  }

  /** Called by the clock; returns the new revision when the file changed the rules. */
  tick(): number | null {
    if (!existsSync(this.path)) return null
    const mtime = statSync(this.path).mtimeMs
    if (mtime === this.lastMtime) return null
    this.lastMtime = mtime
    const text = readFileSync(this.path, 'utf8')
    const hash = createHash('sha256').update(text).digest('hex')
    if (this.db.prepare("SELECT value FROM kernel_state WHERE key = 'rules_file_hash'").get()?.value === hash) return null
    this.db.prepare("INSERT INTO kernel_state (key, value) VALUES ('rules_file_hash', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(hash)
    let rules: Rule[]
    try {
      rules = RulesSchema.parse(parse(text) ?? [])
    } catch (error) {
      this.ledger.append({ kind: 'policy.rejected', actor: 'owner-file', subject: 'policy/rules.yaml', data: { error: String(error).slice(0, 1000) } })
      return null
    }
    const current = this.policy.current().policy
    if (JSON.stringify(current.router.rules) === JSON.stringify(rules)) return null
    return this.policy.propose({ ...current, router: { ...current.router, rules } }, 'owner-file', 'policy/rules.yaml')
  }
}

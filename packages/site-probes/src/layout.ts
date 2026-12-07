import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMMAND_PURPOSES, SCRIPT_NAME } from '@daemon/contract'

/**
 * The site probe (`layout` and `declared`): file presence only, plus the **names** of
 * `package.json` scripts. A script's body is never read into a fact; a declared command line is
 * composed here from a validated name. Nothing is run.
 */

export type Purpose = typeof COMMAND_PURPOSES[number]

export interface Layout {
  readonly vcs: 'git' | null
  readonly packageManager: 'pnpm' | 'npm' | 'yarn' | 'bun' | 'cargo' | 'go' | null
  readonly workspace: boolean
  readonly languages: string[]
}

export interface DeclaredCommand {
  readonly purpose: Purpose
  readonly line: string
}

export interface SiteLayout {
  readonly layout: Layout
  readonly declared: DeclaredCommand[]
  /** sha256 over every manifest and lockfile present; a change re-measures the site and demotes proven commands. */
  readonly manifestHash: string
}

const MANIFESTS = ['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', 'pnpm-workspace.yaml', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'pyproject.toml'] as const
const LOCKFILES: ReadonlyArray<[string, Layout['packageManager']]> = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']]
/** Script names that are a purpose under another name. */
const ALIASES: Readonly<Record<string, Purpose>> = { start: 'run', dev: 'run', tsc: 'typecheck', fmt: 'format' }

export function measureLayout(folder: string): SiteLayout {
  const has = (name: string) => existsSync(join(folder, name))
  const hash = createHash('sha256')
  for (const name of MANIFESTS) {
    if (!has(name)) continue
    hash.update(`${name}\0`)
    hash.update(readFileSync(join(folder, name)))
  }
  const languages: string[] = []
  const declared: DeclaredCommand[] = []
  let packageManager: Layout['packageManager'] = null
  let workspace = has('pnpm-workspace.yaml')

  if (has('package.json')) {
    packageManager = LOCKFILES.find(([file]) => has(file))?.[1] ?? 'npm'
    languages.push(has('tsconfig.json') ? 'TypeScript' : 'JavaScript')
    const pkg = readJson(join(folder, 'package.json'))
    if (pkg !== null && pkg.workspaces !== undefined) workspace = true
    declared.push({ purpose: 'install', line: `${packageManager} install` })
    const scripts = pkg !== null && typeof pkg.scripts === 'object' && pkg.scripts !== null ? Object.keys(pkg.scripts) : []
    for (const name of scripts.sort()) {
      if (!SCRIPT_NAME.test(name)) continue
      const purpose = purposeOf(name)
      if (purpose !== null) declared.push({ purpose, line: `${packageManager} run ${name}` })
    }
  }
  if (has('Cargo.toml')) {
    packageManager ??= 'cargo'
    languages.push('Rust')
    declared.push({ purpose: 'build', line: 'cargo build' }, { purpose: 'test', line: 'cargo test' })
  }
  if (has('go.mod')) {
    packageManager ??= 'go'
    languages.push('Go')
    declared.push({ purpose: 'build', line: 'go build ./...' }, { purpose: 'test', line: 'go test ./...' })
  }
  if (has('pyproject.toml')) languages.push('Python')

  return {
    layout: { vcs: has('.git') ? 'git' : null, packageManager, workspace, languages },
    declared,
    manifestHash: hash.digest('hex'),
  }
}

/** `test`, `test:unit` and `start` have a purpose; `postinstall` or `release` do not. */
export function purposeOf(script: string): Purpose | null {
  const head = script.split(':')[0]!
  if ((COMMAND_PURPOSES as readonly string[]).includes(head)) return head as Purpose
  return ALIASES[head] ?? null
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

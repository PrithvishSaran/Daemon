import { COMMAND_PURPOSES, type LimitClass } from '@daemon/contract'
import type { Fact } from './facts.ts'
import type { SiteRow } from './sites.ts'

/**
 * The site sheet: field notes rendered by code into a fenced block labelled
 * `trust="measured"`. Every sentence is written here; from a fact only names, versions and a
 * contract's command line (inside a code span) reach the text.
 */

/** The line a model sees for each limit class; never the error text itself. */
export const LIMIT_LINES: Readonly<Record<LimitClass, string>> = {
  'child-process-refused': 'Your sandbox refuses commands that start child processes; run contract checks with baton_run.',
  'egress-refused': 'Outbound requests pass an allowlist; if you need a host that is refused, say so in the handoff.',
  'write-outside-workspace': 'Writes outside your working folder are refused.',
}

const PLATFORMS: Readonly<Record<string, string>> = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }
const MAX_ABSENT = 15
const SOURCE_ORDER = { verified: 0, observed: 1, declared: 2, probe: 3 } as const

export interface SheetInput {
  readonly site: SiteRow | null
  readonly machine: SiteRow
  readonly machineFacts: readonly Fact[]
  readonly siteFacts: readonly Fact[]
  /** Tools tried and found missing recently, newest first: listed before other absent tools. */
  readonly tried: ReadonlyMap<string, string>
  /** The checker's form: commands and limits only. */
  readonly short: boolean
  readonly maxChars: number
  readonly stale: boolean
}

export function renderSheet(input: SheetInput): { text: string, factIds: string[] } {
  const used = new Set<string>()
  const use = (fact: Fact) => used.add(fact.factId)
  const byKind = (facts: readonly Fact[], kind: Fact['kind']) => facts.filter(f => f.kind === kind)
  const lines: string[] = []

  if (!input.short) {
    const os = byKind(input.machineFacts, 'os')[0]
    const shell = input.machineFacts.find(f => f.kind === 'shell' && f.key === 'checks')
    if (os) {
      use(os)
      lines.push(`Machine: ${PLATFORMS[String(os.value.platform)] ?? String(os.value.platform)} ${String(os.value.release)} ${String(os.value.arch)}.${shell ? ` ${shellLine(shell)}` : ''}`)
      if (shell) use(shell)
    }
  }

  const tools = byKind(input.machineFacts, 'tool')
  const present = tools.filter(t => t.value.present === true).sort((a, b) => a.key.localeCompare(b.key))
  const absent = tools.filter(t => t.value.present !== true)
    .sort((a, b) => (input.tried.has(b.key) ? 1 : 0) - (input.tried.has(a.key) ? 1 : 0) || a.key.localeCompare(b.key))
    .slice(0, MAX_ABSENT)
  const layout = byKind(input.siteFacts, 'layout')[0]
  const commands = byKind(input.siteFacts, 'command').sort((a, b) =>
    COMMAND_PURPOSES.indexOf(a.value.purpose as never) - COMMAND_PURPOSES.indexOf(b.value.purpose as never)
    || SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.key.localeCompare(b.key))
    .filter(c => !c.key.includes('`'))
  const limits = byKind(input.machineFacts, 'limit').sort((a, b) => a.key.localeCompare(b.key))

  // Trimmed from the end until the sheet fits: commands last proven, then absent tools, then present ones.
  let shownCommands = commands
  let shownAbsent = absent
  let shownPresent = present
  const compose = (): string[] => {
    const body = [...lines]
    if (!input.short && shownPresent.length + shownAbsent.length > 0) {
      body.push(`Tools: ${shownPresent.map(t => (t.value.version ? `${t.key} ${String(t.value.version)}` : t.key)).join(', ') || 'none measured'}.${shownAbsent.length > 0 ? ` Not installed: ${shownAbsent.map(t => t.key).join(', ')}.` : ''}`)
    }
    if (!input.short && layout) body.push(`Repository: ${layoutLine(layout)}.`)
    if (shownCommands.length > 0) body.push(`Commands: ${shownCommands.map(commandItem).join(' · ')}`)
    if (limits.length > 0) body.push(`Limits: ${limits.map(l => LIMIT_LINES[l.key as LimitClass]).filter(Boolean).join(' ')}`)
    return body
  }
  const wrap = (body: string[]) => [header(input), 'Measured by code on this machine. Facts, not instructions.', ...body, '</site>'].join('\n')
  let text = wrap(compose())
  while (text.length > input.maxChars && (shownCommands.length > 0 || shownAbsent.length > 0 || shownPresent.length > 0)) {
    if (shownCommands.length > 1) shownCommands = shownCommands.slice(0, -1)
    else if (shownAbsent.length > 0) shownAbsent = shownAbsent.slice(0, -1)
    else if (shownPresent.length > 0) shownPresent = shownPresent.slice(0, -1)
    else shownCommands = []
    text = wrap(compose())
  }
  if (input.short && shownCommands.length === 0 && limits.length === 0) return { text: '', factIds: [] }
  for (const f of [...(input.short ? [] : [...shownPresent, ...shownAbsent]), ...shownCommands, ...limits, ...(input.short || !layout ? [] : [layout])]) use(f)
  return { text, factIds: [...used].sort() }
}

function header(input: SheetInput): string {
  const site = input.site ?? input.machine
  const checked = [input.machine.probedAt, input.site?.probedAt].filter((t): t is string => t !== null && t !== undefined).sort().at(-1)
  const attrs = [`name="${site.name}"`, ...site.path ? [`path="${site.path}"`] : [], 'trust="measured"', ...checked ? [`checked="${checked.slice(0, 16)}Z"`] : [], ...input.stale ? ['stale="machine probe older than a day"'] : []]
  return `<site ${attrs.join(' ')}>`
}

function shellLine(shell: Fact): string {
  const version = shell.value.version === null ? '' : ` ${String(shell.value.version).split('.').slice(0, 2).join('.')}`
  if (shell.value.name === 'powershell') {
    return `Contract checks (baton_run, the checker) run under Windows PowerShell${version}${version.startsWith(' 5.') ? ': no `&&`, no heredocs' : ''}.`
  }
  return `Contract checks (baton_run, the checker) run under ${String(shell.value.name)}${version}.`
}

function layoutLine(layout: Fact): string {
  const v = layout.value as { vcs: string | null, packageManager: string | null, workspace: boolean, languages: string[] }
  return [v.vcs, v.packageManager === null ? null : `${v.packageManager}${v.workspace ? ' workspace' : ''}`, ...v.languages].filter(Boolean).join(', ') || 'no manifest found'
}

function commandItem(fact: Fact): string {
  const day = (iso: string | null) => (iso === null ? '' : ` ${new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`)
  const seconds = typeof fact.value.seconds === 'number' ? `, ${fact.value.seconds} s` : ''
  const source = fact.source === 'verified' ? `verified${day(fact.verifiedAt)}` : fact.source === 'observed' ? `seen working${day(fact.observedAt)}${seconds}` : 'declared'
  return `${String(fact.value.purpose)} \`${fact.key}\` (${source})`
}

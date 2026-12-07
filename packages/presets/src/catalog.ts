/**
 * The presets the owner picks from in daemon's app, in picker order. One list for the switch guide in
 * every preset's prompt, the `suggest_preset` tool, and the bundle test that keeps
 * `packages/bundle/cordis.patch.yml` in step (names, descriptions and order there must match).
 */

/**
 * What a session on the preset can call, so its capability map names a tool only where the preset
 * mounts it and a preset to switch to everywhere else. The presets test derives each flag from the
 * preset's row in `packages/bundle/cordis.patch.yml`.
 */
export interface Reach {
  /** `@daemon/console/tools`: daemon_status, daemon_work, routines, watches, settings, platforms. */
  readonly daemon: boolean
  readonly shell: boolean
  /** File tools that write and edit. */
  readonly edit: boolean
  /** web_search and web_fetch. */
  readonly web: boolean
  readonly subagents: boolean
  /** dsh's `workflow` tool, enabled. */
  readonly workflow: boolean
  /** `memory_search` over what the owner told daemon anywhere (`@daemon/memory/search-plugin`). */
  readonly memory: boolean
  /** dsh's plugin manager and market, enabled. */
  readonly plugins: boolean
  /** show_ui cards (`@daemon/openui/tools`). */
  readonly cards: boolean
  /** The `skill` tool, which loads the `daemon` skill. */
  readonly skill: boolean
  readonly present: boolean
}

export interface PresetInfo {
  readonly id: string
  readonly name: string
  /** The picker's line under the name. */
  readonly description: string
  /** What it is for, in a few words, as the other presets' prompts list it. */
  readonly short: string
  /** What a session on it cannot do, so it knows when to suggest another; empty for the everything preset. */
  readonly cannot: string
  readonly reach: Reach
}

const NONE: Reach = { daemon: false, shell: false, edit: false, web: false, subagents: false, workflow: false, memory: false, plugins: false, cards: false, skill: false, present: false }
const CODING: Reach = { ...NONE, cards: true, shell: true, edit: true, web: true, subagents: true, workflow: true, skill: true, present: true }

export const PRESETS: readonly PresetInfo[] = [
  {
    id: 'daemon',
    name: 'daemon',
    description: 'daemon\'s console with every coding tool. Knows daemon\'s chat platforms, memory, learning and settings and can change them.',
    short: 'daemon itself, background work, everything at once',
    cannot: '',
    reach: { ...CODING, daemon: true, memory: true, plugins: true },
  },
  {
    id: 'daemon-chat',
    name: 'Chat',
    description: 'Talk, ask and plan. Answers with interactive cards (maps, plans, calculators, charts, checklists) and looks things up on the web. No shell or files.',
    short: 'talk, plans, interactive cards',
    cannot: 'run commands, read or change files, or change daemon\'s settings',
    reach: { ...NONE, cards: true, web: true },
  },
  {
    id: 'daemon-code',
    name: 'Code',
    description: 'Builds, changes, runs and tests code in a project: shell, files, plan mode, subagents and the web.',
    short: 'build, fix and test code',
    cannot: 'change daemon\'s own settings, chat platforms, routines or watches',
    reach: CODING,
  },
  {
    id: 'daemon-review',
    name: 'Review',
    description: 'Reviews code and changes without editing anything: reads files, runs read-only commands and reports findings with file and line.',
    short: 'read-only code review',
    cannot: 'edit or write files: it reports, it does not fix',
    reach: { ...NONE, cards: true, shell: true, web: true, skill: true },
  },
  {
    id: 'daemon-research',
    name: 'Research',
    description: 'Researches a question across the web and your files and answers with sources. No shell, no edits.',
    short: 'sourced research',
    cannot: 'run commands or change files',
    reach: { ...NONE, cards: true, web: true },
  },
  {
    id: 'daemon-ops',
    name: 'Ops',
    description: 'Looks after your machines: services, processes, disks, installs, logs, and daemon\'s routines and watches. Asks before changing anything.',
    short: 'machines, services, routines and watches',
    cannot: 'plan in plan mode or delegate to subagents',
    reach: { ...NONE, cards: true, daemon: true, memory: true, shell: true, edit: true, web: true, skill: true },
  },
  {
    id: 'daemon-batch',
    name: 'Batch',
    description: 'Code that writes small scripts calling its tools in batches: for large or repetitive changes across many files.',
    short: 'bulk code changes by script',
    cannot: 'change daemon\'s own settings, chat platforms, routines or watches',
    reach: { ...CODING, workflow: false },
  },
  {
    id: 'daemon-terminal',
    name: 'Terminal',
    description: 'A lean shell agent in persistent sessions that keep their state between commands: REPLs, dev servers, step-by-step debugging.',
    short: 'stateful shell: REPL, dev server',
    cannot: 'read or edit files except through the shell, search the web, or delegate to subagents',
    reach: { ...NONE, cards: true, shell: true },
  },
  {
    id: 'daemon-builder',
    name: 'Builder',
    description: 'Builds dsh and daemon plugins, presets and skills with dsh\'s authoring tools.',
    short: 'plugins, presets, skills',
    cannot: 'change daemon\'s own settings, chat platforms, routines or watches',
    reach: { ...CODING, plugins: true },
  },
]

/**
 * Registered but kept out of the picker: dsh's own web presets (sessions recorded on them still open)
 * and daemon's internal lanes, which only daemon's plugins start.
 */
export const HIDDEN_PRESETS: ReadonlySet<string> = new Set([
  'standard', 'ptc', 'minimal', 'cordis',
  'daemon-desk', 'daemon-router', 'daemon-memory', 'daemon-memory-ask', 'daemon-reflect',
])

export function presetInfo(id: string): PresetInfo | undefined {
  return PRESETS.find(p => p.id === id)
}

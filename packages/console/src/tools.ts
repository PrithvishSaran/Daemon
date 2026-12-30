import { randomUUID } from 'node:crypto'
import { resolvePaths, PLATFORM_IDS, type PlatformChange, ROUTINE_EXAMPLE, ROUTINE_FORMAT, WATCH_EXAMPLE, WATCH_FORMAT } from '@daemon/contract'
import type { KernelCall } from './api.ts'
import { installGitHubSkill, isPinnedManifest } from './github-skill.ts'
import { readSelfSkill } from './skill.ts'

/**
 * The console agent's tools: the chat in daemon's own dsh app is the owner at the keyboard, so it
 * reads daemon's live state and manages settings, skills and chat platforms. Change tools
 * still go through dsh's approval prompt first (`approvalReason`), which shows the change with any
 * secret masked.
 */

export interface ConsoleTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>) => Promise<unknown>
}

export const CHANGE_TOOLS = ['daemon_settings_change', 'daemon_platform_change', 'daemon_routine_add', 'daemon_watch_add', 'daemon_work', 'daemon_skill'] as const

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[], run: (args: Record<string, unknown>) => Promise<unknown>): ConsoleTool {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: run,
  }
}

function jsonObject(args: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
  if (args[name] === undefined || args[name] === '') return undefined
  let value: unknown
  try {
    value = JSON.parse(String(args[name]))
  } catch {
    throw new Error(`${name} must be a JSON object`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be a JSON object`)
  return value as Record<string, unknown>
}

export function platformChange(args: Record<string, unknown>): PlatformChange {
  const platform = String(args.platform)
  if (!(PLATFORM_IDS as readonly string[]).includes(platform)) throw new Error(`platform must be one of ${PLATFORM_IDS.join(', ')}`)
  const secrets = jsonObject(args, 'secrets')
  const settings = jsonObject(args, 'settings')
  return {
    platform: platform as PlatformChange['platform'],
    ...typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {},
    ...secrets ? { secrets: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, String(v)])) } : {},
    ...settings ? { settings } : {},
  }
}

/** What dsh's approval prompt shows for a change tool call; a secret only by its length and last four characters. */
export function approvalReason(name: string, args: Record<string, unknown>): string {
  if (name === 'daemon_settings_change') return `Change daemon's settings: ${String(args.summary ?? '')}\n${String(args.patch ?? '')}`
  if (name === 'daemon_routine_add' || name === 'daemon_watch_add') return `Add or replace a daemon ${name === 'daemon_routine_add' ? 'routine' : 'watch'}:\n${String(args.file ?? '')}`
  if (name === 'daemon_skill') return 'Install third-party instructions and supporting files for future app chats from ' + String(args.url)
  if (name === 'daemon_work') return workReason(args)
  let change: PlatformChange
  try {
    change = platformChange(args)
  } catch (error) {
    return `Change a chat platform (not valid yet: ${error instanceof Error ? error.message : String(error)})`
  }
  const lines = [`Change the ${change.platform} chat platform: ${String(args.summary ?? '')}`]
  if (change.enabled !== undefined) lines.push(`- connected: ${change.enabled ? 'on' : 'off'}`)
  for (const [key, value] of Object.entries(change.secrets ?? {})) lines.push(`- ${key}: ${value.length} characters ending ${value.slice(-4)}`)
  for (const [key, value] of Object.entries(change.settings ?? {})) lines.push(`- ${key}: ${JSON.stringify(value)}`)
  return lines.join('\n')
}

/** The approval text for `daemon_work`: where it runs, what it may do, and which files go with it. */
function workReason(args: Record<string, unknown>): string {
  const where = typeof args.folder === 'string' ? `in ${args.folder}` : typeof args.machine === 'string' ? `on ${args.machine}` : 'on this machine, in a new folder'
  const files = Array.isArray(args.files) && args.files.length > 0 ? [`- files: ${args.files.map(String).join(', ')}`] : []
  const criteria = Array.isArray(args.criteria) ? args.criteria.map(c => `- done when: ${String(c)}`) : []
  return [`Start background work (${String(args.class ?? 'task')}) ${where}: ${String(args.title ?? '')}`, `- scope: ${String(args.scope ?? '')}`, ...criteria, ...files].join('\n')
}

export function consoleTools(call: KernelCall, owner: () => string): ConsoleTool[] {
  return [
    tool('daemon_status', 'Verify live daemon state before reporting it. Use overview by default, config for settings, platforms for connections, machines for linked computers and folders, scorecard for recent performance. Capabilities returns the full daemon skill. Skip it if already loaded.', {
      section: { type: 'string', enum: ['capabilities', 'overview', 'platforms', 'config', 'scorecard', 'machines'] },
      path: { type: 'string', description: 'With config: a dotted path; leave out for all settings.' },
    }, [], async (args) => {
      if (args.section === 'capabilities') return { capabilities: readSelfSkill().body }
      if (args.section === 'platforms') return call('gateway.platforms', {})
      if (args.section === 'scorecard') return call('score.render', {})
      if (args.section === 'machines') return call('sites.view', {})
      if (args.section === 'config') return call('policy.view', typeof args.path === 'string' && args.path !== '' ? { path: args.path } : {})
      return call('self.status', { personId: owner() })
    }),

    tool('daemon_skill', 'Preview a public GitHub skill URL. Only when the owner requests installation, install the pinned URL from preview. Never run setup scripts.', {
      action: { type: 'string', enum: ['preview', 'install'] },
      url: { type: 'string', description: 'HTTPS GitHub repository, folder or SKILL.md link.' },
    }, ['action', 'url'], async (args) => {
      const url = String(args.url)
      const preview = args.action === 'preview'
      if (!preview && (args.action !== 'install' || !isPinnedManifest(url))) throw new Error('Preview first and use the pinned SKILL.md URL')
      const result = await installGitHubSkill(url, resolvePaths().dshHome, preview)
      return preview ? result : { installed: result.name, pinned: result.pinned, next: 'Use the skill by name in a new daemon or Code chat.' }
    }),

    tool('daemon_settings_change', [
      'Change daemon\'s settings (Policy) when the owner asks. Give only the settings to change as a partial JSON object nested by section, e.g. {"learner":{"enabled":true,"mode":"efficient"}} (learning modes: low, efficient, high, custom); read the current values with daemon_status section "config" first.',
      'models and quota are file-only (policy/pending.yaml). The app shows the owner the call first (in Full access it runs at once); the result lists every value that changed.',
    ].join(' '), {
      patch: { type: 'string', description: 'JSON object: only the settings to change, nested by section.' },
      summary: { type: 'string', description: 'One line: what the change does.' },
    }, ['patch', 'summary'], async (args) => {
      const patch = jsonObject(args, 'patch')
      if (!patch) throw new Error('patch must be a JSON object')
      return call('policy.changeApply', { patch, summary: String(args.summary).slice(0, 300), actor: 'owner:console' })
    }),

    tool('daemon_platform_change', [
      'Connect, change or turn off one of daemon\'s chat platforms when the owner asks: save a bot token or password they gave you, change its settings, or turn it on or off. Read daemon_status section "platforms" first.',
      'Secret keys: telegram tokenRef; discord tokenRef; slack botTokenRef (xoxb-) and appTokenRef (xapp-); email passwordRef; github tokenRef and webhookSecretRef. Settings: discord freeResponseChannels (list of channel ids); email address, user, imap {host}, smtp {host}; github port.',
      'Tokens go into the credential store, settings into gateway.yaml, and the platform reconnects at once. The app shows the owner the call first (in Full access it runs at once). Never repeat a secret back.',
    ].join(' '), {
      platform: { type: 'string', enum: [...PLATFORM_IDS] },
      enabled: { type: 'boolean', description: 'Turn the platform on (true) or off (false); leave out to keep it as it is.' },
      secrets: { type: 'string', description: 'JSON object of secret key to value, e.g. {"tokenRef":"..."}; leave out to keep the saved ones.' },
      settings: { type: 'string', description: 'JSON object of plain settings; leave out to keep them.' },
      summary: { type: 'string', description: 'One line: what the change does, without any secret.' },
    }, ['platform', 'summary'], async (args) => call('gateway.platformApply', { change: platformChange(args), actor: 'owner:console' })),

    tool('daemon_routine_add', [
      'Add or replace one of daemon\'s routines when the owner wants something done on a schedule ("every morning…", "each Friday…", "remind me at 5"). This is daemon\'s only scheduler: there is no other schedule tool.',
      'Write the whole routine file; the kernel compiles it and refuses one that does not. A file with the id of an existing routine replaces it. The app shows the owner the call first (in Full access it runs at once); the routine then shows on the Automations page.',
      ROUTINE_FORMAT,
      `Example:\n${ROUTINE_EXAMPLE}`,
    ].join(' '), {
      file: { type: 'string', description: 'The whole routine file: YAML front matter between --- lines, then instructions.' },
    }, ['file'], async (args) => call('files.ownerApply', { kind: 'routine', text: String(args.file), actor: 'owner:console' })),

    tool('daemon_work', [
      'Hand work to a background worker of daemon: on this server, on another machine linked to daemon (the owner\'s laptop), or in a folder a machine offers. This is the only way this chat reaches files on the owner\'s laptop: read daemon_status section "machines" first for the names.',
      'The owner may have several computers linked (Windows and Linux). When they say "my computer" and more than one is linked, ask them which one by name before calling this; never pick one for them. A message that names a machine or a <machine>:<folder> already says which.',
      'Use it for work that runs a while, needs the laptop\'s files or tools, or should survive this chat. The worker reports back on its own to the owner\'s chat with daemon, and the work shows on the Runs page (with its files to download when it ran on this server).',
      'Files the owner uploaded in this chat can go with it (their paths as the upload shows them), for work on this server only. The app shows the owner the call first (in Full access it runs at once).',
    ].join(' '), {
      class: { type: 'string', enum: ['quick', 'task', 'campaign'], description: 'quick: one short step; task: several steps; campaign: a large job over hours or days.' },
      title: { type: 'string', description: 'At most 80 characters.' },
      scope: { type: 'string', description: 'What the worker may do, and what it must not (10-2000 characters).' },
      criteria: { type: 'array', items: { type: 'string' }, description: '1-5 done criteria, each a short sentence.' },
      folder: { type: 'string', description: 'A folder to work on: <machine>:<folder> for one a machine offers (e.g. laptop:daemon), or an absolute path on this server. Leave out for a new, empty folder.' },
      folderMode: { type: 'string', enum: ['direct', 'copy'], description: 'With folder, only if the owner said so: direct = in the folder itself (only where offered for writing), copy = on a copy.' },
      machine: { type: 'string', description: 'A machine to run on with no folder (e.g. laptop), to use its tools.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Paths of files the owner uploaded in this chat that the work needs (at most 10).' },
      minutes: { type: 'integer', description: 'Wall-time budget, if the owner gave one.' },
    }, ['class', 'title', 'scope', 'criteria'], async (args) => call('tickets.createFromApp', {
      requestId: randomUUID(),
      class: args.class as 'quick' | 'task' | 'campaign',
      title: String(args.title),
      scope: String(args.scope),
      criteria: Array.isArray(args.criteria) ? args.criteria.map(String) : [],
      ...typeof args.folder === 'string' && args.folder !== '' ? { folder: args.folder } : {},
      ...args.folderMode === 'direct' || args.folderMode === 'copy' ? { folderMode: args.folderMode } : {},
      ...typeof args.machine === 'string' && args.machine !== '' ? { machine: args.machine } : {},
      ...Array.isArray(args.files) && args.files.length > 0 ? { files: args.files.map(String) } : {},
      ...typeof args.minutes === 'number' ? { minutes: args.minutes } : {},
    })),

    tool('daemon_watch_add', [
      'Add or replace one of daemon\'s watches when the owner wants to be told when something breaks or changes ("tell me when the tests go red", "watch my site"). A watch is checked by code and costs no quota while healthy.',
      'Write the whole watch file; the kernel compiles it and refuses a dangerous command. The app shows the owner the call first (in Full access it runs at once); the watch then shows on the Automations page.',
      WATCH_FORMAT,
      `Example:\n${WATCH_EXAMPLE}`,
    ].join(' '), {
      file: { type: 'string', description: 'The whole watch file: YAML front matter between --- lines, then notes for the owner.' },
    }, ['file'], async (args) => call('files.ownerApply', { kind: 'watch', text: String(args.file), actor: 'owner:console' })),
  ]
}

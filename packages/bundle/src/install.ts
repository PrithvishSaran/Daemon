import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DaemonPaths } from '@daemon/contract'
import { type Addon, offerAddons } from '@daemon/hands-daemon/profile'
import { type SupervisorConfig, SupervisorConfigSchema, configPath } from '@daemon/supervisor/config'
import { parse, stringify } from 'yaml'

/**
 * Sets up the `daemon` dsh profile in daemon's own home (never `~/.dsh`) and the supervisor
 * config. Idempotent, and it never overwrites a file the owner has edited.
 */

export const PROFILE = 'daemon'
export const BUNDLE_PACKAGE = '@daemon/bundle'
export const BUNDLE_DIR = join(import.meta.dirname, '..')
export const SETUP_PROFILE = 'daemon-setup'
export const SETUP_PACKAGE = '@daemon/setup'
const SETUP_DIR = join(BUNDLE_DIR, '..', 'setup')

/** daemon's add-ons in the app's profile. */
export const ADDONS: readonly Addon[] = [
  { package: '@daemon/office', dir: join(BUNDLE_DIR, '..', 'office') },
]

function profileBundles(profileDir: string): string[] {
  const file = join(profileDir, 'package.json')
  if (!existsSync(file)) return []
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
  return manifest.dsh?.profile?.bundles ?? []
}

export interface InstallOptions {
  readonly paths: DaemonPaths
  readonly harnessDir: string
  readonly nodePath: string
  /** The owner's one credential store, shared with their own dsh under its lock. Never read here. */
  readonly credentialsPath: string
  readonly webPort: number
}

/** Runs `dsh <args>` from the harness root with `DSH_HOME` = daemon's home. */
export type DshRunner = (args: readonly string[]) => void

export function install(options: InstallOptions, runDsh: DshRunner): string[] {
  const { paths } = options
  const done: string[] = []
  const profileDir = join(paths.dshHome, 'profiles', PROFILE)

  if (!existsSync(join(profileDir, 'package.json'))) {
    runDsh(['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'])
    done.push(`created profile ${profileDir} from the web template`)
  }

  if (!profileBundles(profileDir).includes(BUNDLE_PACKAGE)) {
    runDsh(['plugin', '--profile', PROFILE, 'add', `link:${BUNDLE_DIR.replaceAll('\\', '/')}`])
    done.push(`installed ${BUNDLE_PACKAGE}`)
  }
  // The add-ons: bundles of their own, offered once; the owner turns them on or off on the Plugins page.
  done.push(...offerAddons(profileDir, spec => runDsh(['plugin', '--profile', PROFILE, 'add', spec]), ADDONS))

  // The short-lived profile `daemon setup` runs sign-ins in: dsh-base plus the setup plugin.
  // `dsh plugin` initializes it as a base-backed profile on first use.
  const setupProfileDir = join(paths.dshHome, 'profiles', SETUP_PROFILE)
  if (!profileBundles(setupProfileDir).includes(SETUP_PACKAGE)) {
    runDsh(['plugin', '--profile', SETUP_PROFILE, 'add', `link:${SETUP_DIR.replaceAll('\\', '/')}`])
    done.push(`installed ${SETUP_PACKAGE} into profile ${SETUP_PROFILE}`)
  }

  const ownerPatch = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(ownerPatch) || isEmptyPatch(readFileSync(ownerPatch, 'utf8'))) {
    writeFileSync(ownerPatch, ownerPatchText(options.credentialsPath))
    done.push(`wrote ${ownerPatch}`)
  }

  const supervisorFile = configPath(paths)
  if (!existsSync(supervisorFile)) {
    mkdirSync(paths.supervisorDir, { recursive: true })
    const header = '# daemon supervisor: what to start and how. No secrets. Edit and restart the supervisor.\n'
    writeFileSync(supervisorFile, header + stringify(supervisorConfig(options)))
    done.push(`wrote ${supervisorFile}`)
  } else {
    // An install from an earlier phase lacks the newer children: add each one, keeping the owner's
    // other edits. An explicit `null` is the owner's choice (or, for hands, the worker-principal install) and stays.
    const current = parse(readFileSync(supervisorFile, 'utf8')) as Record<string, unknown> | null
    const fresh = supervisorConfig(options)
    for (const key of ['hands', 'panel', 'siteLink'] as const) {
      if (current === null || Object.hasOwn(current, key)) continue
      const text = readFileSync(supervisorFile, 'utf8')
      writeFileSync(supervisorFile, `${text.trimEnd()}\n${stringify({ [key]: fresh[key] })}`)
      done.push(`added the ${key === 'hands' ? 'hands daemon' : key === 'panel' ? 'panel' : 'site link'} to ${supervisorFile}`)
    }
  }

  done.push(...firstRunDefaults(paths, options.credentialsPath))

  return done
}

/**
 * A fresh home gets the two chats that need no account (the panel's and the local folder) and the
 * owner's local account, or no chat adapter runs. Written only while missing: later edits are the owner's.
 */
export function firstRunDefaults(paths: DaemonPaths, credentialsPath: string): string[] {
  const done: string[] = []
  const gatewayFile = join(paths.osHome, 'gateway.yaml')
  if (!existsSync(gatewayFile)) {
    mkdirSync(paths.osHome, { recursive: true })
    const header = '# Chat platforms daemon connects to; tokens live in the credential store, never here.\n'
    writeFileSync(gatewayFile, header + stringify({ credentialsFile: credentialsPath.replaceAll('\\', '/'), local: { enabled: true }, web: { enabled: true } }))
    done.push(`wrote ${gatewayFile}`)
  }
  if (!existsSync(paths.ownerFile)) {
    mkdirSync(paths.osHome, { recursive: true })
    writeFileSync(paths.ownerFile, `# Owner accounts (platform:userId). The kernel reads this file; edit freely.\n${stringify({ name: 'Owner', accounts: ['local:owner'] })}`)
    done.push(`wrote ${paths.ownerFile}`)
  }
  return done
}

export function supervisorConfig(options: InstallOptions): SupervisorConfig {
  const repo = join(BUNDLE_DIR, '..', '..')
  return SupervisorConfigSchema.parse({
    kernel: { command: options.nodePath, args: [join(repo, 'kernel', 'src', 'main.ts'), '--supervised'] },
    host: {
      command: options.nodePath,
      args: ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', PROFILE, '--no-open', '--port', String(options.webPort)],
      // dsh from source must start in the harness root, or tsx cannot resolve @deepseek-ai/cordis.
      cwd: options.harnessDir,
    },
    // Until the worker-principal install the hands daemon runs as the owner, under the supervisor.
    hands: { command: options.nodePath, args: [join(repo, 'hands-daemon', 'src', 'main.ts'), '--harness', options.harnessDir] },
    // The panel page on 127.0.0.1; its link (with the token) is in the panel's log.
    panel: { command: options.nodePath, args: [join(repo, 'packages', 'panel', 'src', 'main.ts'), String(options.webPort + 1)] },
    // Runs only when install.yaml says role: site; a brain never starts it.
    siteLink: { command: options.nodePath, args: [join(repo, 'site-link', 'src', 'main.ts')] },
  })
}

/** The machine-specific owner layer: point credentials at the one shared store. */
export function ownerPatchText(credentialsPath: string): string {
  return [
    '# Owner patch layer for the daemon profile, applied after every bundle layer. Edit freely;',
    '# the installer only writes this file while it is still empty.',
    '',
    '# Share the owner\'s one credential store, so token refreshes run under its cross-process lock.',
    '- id: credentials',
    "  name: '@deepseek-ai/dsh-credentials-local'",
    '  config:',
    `    path: ${JSON.stringify(credentialsPath.replaceAll('\\', '/'))}`,
    '',
  ].join('\n')
}

/** True for a patch file with no rows: only comments and an empty list. */
function isEmptyPatch(text: string): boolean {
  const body = text.split(/\r?\n/).filter(line => line.trim() !== '' && !line.trim().startsWith('#')).join('').trim()
  return body === '' || body === '[]'
}

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { handsPaths } from '@daemon/contract'

/**
 * The one shared hands profile (`daemon-hands`): dsh's ACP
 * app with the standard coding plane, a sandbox rooted at the Ticket's worktree, approvals that
 * never escalate (fail closed, effects are approved in the host), and a model route that
 * reaches only the host's model broker with a per-Ticket placeholder token. Its patch file is
 * managed: the installer rewrites it every run.
 */

export const HANDS_PROFILE = 'daemon-hands'
export const BATON_PACKAGE = '@daemon/hands-baton'

/** Runs `dsh <args>` from the runtime folder with `DSH_HOME` = the hands root. */
export type HandsDshRunner = (args: readonly string[], dshHome: string) => void

const MANAGED_HEADER = '# Managed by daemon (hands-daemon/src/profile.ts): rewritten on every install. Do not edit.'

export function handsPatchText(): string {
  return `${MANAGED_HEADER}
# The worker's only model route: the host broker on loopback, with the Ticket's placeholder token.
# SSE, not WebSocket, so the broker sees and meters every request.
- id: llm-pi-ai
  config:
    providers:
      openai-codex:
        baseURL: !!js process.env.DAEMON_BROKER_URL
        transport: sse
        apiKeyEnv: DAEMON_HANDS_TOKEN
        models:
          - id: gpt-6.1-terra
            name: GPT-6.1 Terra
            contextWindow: 500000
            maxTokens: 128000
            input: [text, image]
            reasoningEfforts: { off: null, minimal: low, low: low, medium: medium, high: high, xhigh: xhigh, max: max }
          - id: gpt-6.1-sol
          - id: gpt-6-astra
- id: acp
  config:
    provider: openai-codex
    model: gpt-6.1-terra
- id: agent-default-model
  config:
    provider: openai-codex
    model: gpt-6.1-terra
    reasoningEffort: medium
# workspace-write on the Ticket's worktree (dsh itself runs from the runtime folder, so not cwd).
- id: sandbox-policy
  config:
    mode: workspace-write
    workspaceRoot: !!js process.env.DAEMON_WORKTREE
# Context keeper: compact at 80% of the window keeping the newest 16% verbatim; Terra's
# 500k window is a long-window route and compacts at 85%.
- id: compaction-basic
  config:
    thresholdRatio: 0.8
    retainRatio: 0.16
    modelPolicies:
      - provider: openai-codex
        model: gpt-6.1-terra
        thresholdRatio: 0.85
# The engine's default concurrency follows the CPU count: one agent at a time on 2 cores and, from 11
# cores, more than the 8 live subagents dsh allows, which fails the whole run.
- id: workflow-ptc
  config:
    provider: spawn
    maxConcurrentAgents: 6
    maxTotalAgents: 100
# Never escalate: anything outside the sandbox is refused, not asked (fail closed).
- id: approval
  config:
    policy: never
# A real browser, run by the host and reached through the broker with the Ticket's placeholder token.
- insert:
    - id: daemon-browser
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: !!js "!process.env.DAEMON_BROKER_URL"
      config:
        transport: streamable-http
        serverName: browser
        url: !!js "(process.env.DAEMON_BROKER_URL ?? '') + '/browser/mcp'"
        headers:
          authorization: !!js "'Bearer ' + (process.env.DAEMON_HANDS_TOKEN ?? '')"
        toolCallTimeoutMs: 360000
`
}

/** Workers get the Office add-on (its plugin sees DAEMON_WORKTREE and serves the worktree). */
export function handsAddons(batonPackageDir: string): Addon[] {
  const office = join(batonPackageDir, '..', 'office')
  return existsSync(join(office, 'package.json')) ? [{ package: '@daemon/office', dir: office }] : []
}

function profileBundles(profileDir: string): string[] {
  const file = join(profileDir, 'package.json')
  if (!existsSync(file)) return []
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as { dsh?: { profile?: { bundles?: string[] } } }
  return manifest.dsh?.profile?.bundles ?? []
}

export interface Addon { readonly package: string, readonly dir: string }

/** The record of add-ons the installer has added to a profile, so it adds each one once only. */
export const ADDONS_RECORD = 'daemon-addons.json'

/**
 * Adds each add-on bundle to a profile the first time only (`dsh plugin add link:<dir>`), and records
 * it. An add-on the owner later turns off or removes on the Plugins page stays as they left it: the
 * record, not the profile's current bundles, decides. One already in the profile is only recorded.
 */
export function offerAddons(profileDir: string, add: (spec: string) => void, addons: readonly Addon[]): string[] {
  const recordFile = join(profileDir, ADDONS_RECORD)
  const offered = new Set<string>(existsSync(recordFile) ? (JSON.parse(readFileSync(recordFile, 'utf8')) as { offered?: string[] }).offered ?? [] : [])
  const manifest = existsSync(join(profileDir, 'package.json')) ? JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> } : {}
  const done: string[] = []
  for (const addon of addons) {
    if (offered.has(addon.package)) continue
    if (manifest.dependencies?.[addon.package] === undefined) {
      add(`link:${addon.dir.replaceAll('\\', '/')}`)
      done.push(`added the ${addon.package} add-on to ${profileDir}`)
    }
    offered.add(addon.package)
  }
  if (done.length > 0 || !existsSync(recordFile)) writeFileSync(recordFile, `${JSON.stringify({ offered: [...offered].sort() }, null, 2)}\n`)
  return done
}

/** Creates the profile from the acp template, adds the baton tools and the add-ons workers use, and rewrites the managed patch. */
export function installHandsProfile(handsRoot: string, runDsh: HandsDshRunner, batonPackageDir: string, addons: readonly Addon[] = handsAddons(batonPackageDir)): string[] {
  const paths = handsPaths(handsRoot)
  const done: string[] = []
  const profileDir = join(paths.profilesDir, HANDS_PROFILE)
  mkdirSync(paths.profilesDir, { recursive: true })
  if (!existsSync(join(profileDir, 'package.json'))) {
    runDsh(['--profile', HANDS_PROFILE, '--from-default-profile', 'acp', '--dump-config'], handsRoot)
    done.push(`created hands profile ${profileDir} from the acp template`)
  }
  if (!profileBundles(profileDir).includes(BATON_PACKAGE)) {
    runDsh(['plugin', '--profile', HANDS_PROFILE, 'add', `link:${batonPackageDir.replaceAll('\\', '/')}`], handsRoot)
    done.push(`installed ${BATON_PACKAGE} into ${HANDS_PROFILE}`)
  }
  done.push(...offerAddons(profileDir, spec => runDsh(['plugin', '--profile', HANDS_PROFILE, 'add', spec], handsRoot), addons))
  const patchFile = join(profileDir, 'cordis.patch.yml')
  const text = handsPatchText()
  if (!existsSync(patchFile) || readFileSync(patchFile, 'utf8') !== text) {
    writeFileSync(patchFile, text)
    done.push(`wrote ${patchFile}`)
  }
  if (process.platform !== 'win32') groupReadable(profileDir)
  return done
}

/**
 * dsh writes some profile files 0600; under POSIX ACLs the group bits are the mask, so the worker
 * principal's read entry (install-hands.sh) would count for nothing. The group is the service user's own.
 */
function groupReadable(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    const mode = statSync(path).mode
    chmodSync(path, mode | (entry.isDirectory() ? 0o050 : 0o040))
    if (entry.isDirectory()) groupReadable(path)
  }
  chmodSync(dir, statSync(dir).mode | 0o050)
}

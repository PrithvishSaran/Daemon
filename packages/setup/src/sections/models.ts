import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import { readPatchRowConfig, upsertPatchRow } from '../config-files.ts'
import { PROFILE, type SetupContext, policyInbox, profilePatch } from '../context.ts'
import type { FlowInfo, SignInResult } from '../protocol.ts'
import type { Prompter } from '../terminal.ts'

const LLM_PREFIX = 'llm-pi-ai/'

/** Model ids suggested per provider; any id the provider serves can be typed instead. */
const SUGGESTED: Readonly<Record<string, { default: string, demanding: string }>> = {
  'openai-codex': { default: 'gpt-6.1-terra', demanding: 'gpt-6.1-sol' },
}

/**
 * Sign in to a model provider with dsh's own flow, enable its route in the daemon profile, and
 * optionally make it daemon's default and demanding route (through the Policy inbox).
 */
export async function signInToModel(ctx: SetupContext, ui: Prompter): Promise<void> {
  const session = await ctx.session()
  const flows = (await session.call<FlowInfo[]>({ op: 'flows' })).filter(f => f.key.startsWith(LLM_PREFIX))
  const ordered = [...flows.filter(f => f.methods.some(m => m.id === 'oauth')), ...flows.filter(f => !f.methods.some(m => m.id === 'oauth'))]
  const key = await ui.choose('Which provider? (subscription sign-ins first)', ordered.map(f => ({
    value: f.key,
    label: `${f.label} (${f.methods.map(m => m.label).join(' or ')})`,
  })))
  const flow = ordered.find(f => f.key === key)!
  const method = flow.methods.length > 1
    ? await ui.choose('How do you want to sign in?', flow.methods.map(m => ({ value: m.id, label: m.label })))
    : flow.methods[0]!.id
  const result = await session.call<SignInResult>({ op: 'sign-in', key, method })
  if (result !== 'authorized') {
    ui.say('Sign-in cancelled; nothing changed.')
    return
  }
  const provider = key.slice(LLM_PREFIX.length)
  enableProvider(ctx, provider)
  ui.say(`Signed in to ${flow.label}. Its route is enabled for daemon.`)
  if (await ui.confirm(`Use ${flow.label} for daemon's default and demanding models?`)) await chooseModels(ctx, ui, provider)
}

/** The bundle's own routes (it declares the Codex models dsh's catalog lacks). */
const BUNDLE_PATCH = join(import.meta.dirname, '..', '..', '..', 'bundle', 'cordis.patch.yml')

/**
 * Adds the provider to the daemon profile's `llm-pi-ai` routes. dsh replaces a patched row's whole
 * config, so the owner row starts from the routes already in force: its own, else the bundle's.
 */
export function enableProvider(ctx: SetupContext, provider: string): void {
  const file = profilePatch(ctx.paths, PROFILE)
  const existing = (readPatchRowConfig(file, 'llm-pi-ai')?.providers ?? readPatchRowConfig(BUNDLE_PATCH, 'llm-pi-ai')?.providers ?? {}) as Record<string, unknown>
  upsertPatchRow(file, { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { ...existing, [provider]: existing[provider] ?? {} } } })
}

export async function chooseModels(ctx: SetupContext, ui: Prompter, provider: string): Promise<void> {
  const suggestion = SUGGESTED[provider]
  const pick = async (role: string, suggested: string | undefined) => {
    const answer = await ui.ask(`Model id for ${role}${suggested ? ` [${suggested}]` : ''}: `)
    return answer || suggested || ''
  }
  const defaultModel = await pick('everyday work (default)', suggestion?.default)
  const demandingModel = await pick('demanding work', suggestion?.demanding)
  if (!defaultModel || !demandingModel) {
    ui.say('No model id given; routes unchanged.')
    return
  }
  writeModelChoice(ctx, provider, defaultModel, demandingModel)
  ui.say('Saved. The kernel applies the new routes within a second if it is running, otherwise at its next start.')
}

/**
 * The host's default model goes in the daemon profile; daemon's own routes go to the Policy inbox,
 * which the kernel validates and turns into a Policy revision.
 */
export function writeModelChoice(ctx: SetupContext, provider: string, defaultModel: string, demandingModel: string): void {
  upsertPatchRow(profilePatch(ctx.paths, PROFILE), {
    id: 'agent-default-model',
    name: '@deepseek-ai/dsh-agent-default-model',
    config: { provider, model: defaultModel, reasoningEffort: 'medium' },
  })
  const inbox = policyInbox(ctx.paths)
  if (existsSync(inbox)) throw new Error(`${inbox} is still waiting for the kernel; start the kernel, then try again`)
  mkdirSync(dirname(inbox), { recursive: true })
  writeFileSync(inbox, stringify({
    routes: {
      default: { provider, model: defaultModel, effort: 'medium' },
      demanding: { provider, model: demandingModel, effort: 'high' },
    },
  }))
}

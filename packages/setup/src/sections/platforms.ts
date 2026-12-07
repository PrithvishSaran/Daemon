import { PLATFORMS as SPECS, type PlatformId, type PlatformSpec } from '@daemon/contract'
import { readYaml, setYamlKeys } from '../config-files.ts'
import { type SetupContext, gatewayYaml } from '../context.ts'
import type { Prompter } from '../terminal.ts'

interface Platform extends PlatformSpec {
  /** Settings that are not secrets, asked before them; `null` skips. */
  readonly settings?: (ui: Prompter, current: Record<string, unknown>) => Promise<Record<string, unknown> | null>
}

const PLATFORMS: readonly Platform[] = SPECS.map(spec => (spec.id === 'email' ? { ...spec, settings: emailSettings } : spec))

/**
 * Connects a chat platform: a checklist, any plain settings, then each secret typed without echo and
 * saved through dsh's credential store, then the platform switched on in `gateway.yaml`. Nothing is
 * stored until every answer is in. The kernel connects to it at its next start.
 */
export async function connectPlatform(ctx: SetupContext, ui: Prompter): Promise<void> {
  const id = await ui.choose('Which platform?', PLATFORMS.map(p => ({ value: p.id, label: p.label })))
  const platform = PLATFORMS.find(p => p.id === id)!
  ui.say(`\n${platform.label} setup:`)
  platform.steps.forEach((step, i) => ui.say(`  ${i + 1}. ${step}`))
  const settings = platform.settings ? await platform.settings(ui, currentSettings(ctx, platform.id)) : {}
  if (settings === null) return skipped(ui)
  const values: string[] = []
  for (const secret of platform.secrets) {
    const value = await ui.secret(`Paste the ${secret.label} (not shown; empty to skip): `)
    if (value === '') return skipped(ui)
    if (secret.shape && !new RegExp(secret.shape.pattern).test(value)) {
      ui.say(`That is not a ${secret.label} (it ${secret.shape.hint}). Nothing changed.`)
      return
    }
    values.push(value)
  }
  const session = await ctx.session()
  for (const [i, secret] of platform.secrets.entries()) await session.call({ op: 'set-key', ref: secret.ref, value: values[i]! })
  enablePlatform(ctx, platform.id, { ...settings, ...Object.fromEntries(platform.secrets.map(s => [s.key, s.ref])) })
  ui.say(`${platform.label} is on; saved in the credential store as ${platform.secrets.map(s => s.ref).join(' and ')}.`)
  ui.say('daemon connects at its next start: Stop-ScheduledTask daemon-supervisor, then Start-ScheduledTask daemon-supervisor (or Restart Windows; Shut down with Fast Startup does not rerun it).')
}

export function enablePlatform(ctx: SetupContext, id: PlatformId, settings: Record<string, unknown>): void {
  setYamlKeys(gatewayYaml(ctx.paths), { [id]: { ...currentSettings(ctx, id), ...settings, enabled: true } })
}

async function emailSettings(ui: Prompter, current: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const address = await ui.ask('Address daemon reads and sends as (empty to skip): ')
  if (address === '') return null
  // The kernel's gateway.yaml schema refuses a malformed address, and a refused file stops it booting.
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
    ui.say('That is not an email address.')
    return null
  }
  const domain = address.slice(address.indexOf('@') + 1)
  const user = await ui.ask(`Login name (Enter for ${address}): `)
  const imap = await ui.ask(`IMAP host (Enter for imap.${domain}): `)
  const smtp = await ui.ask(`SMTP host (Enter for smtp.${domain}): `)
  return {
    address,
    user: user || address,
    imap: { ...mapping(current.imap), host: imap || `imap.${domain}` },
    smtp: { ...mapping(current.smtp), host: smtp || `smtp.${domain}` },
  }
}

function currentSettings(ctx: SetupContext, id: PlatformId): Record<string, unknown> {
  return mapping(readYaml(gatewayYaml(ctx.paths))[id])
}

function mapping(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function skipped(ui: Prompter): void {
  ui.say('Skipped; nothing changed.')
}

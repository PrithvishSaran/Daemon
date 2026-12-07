import { readSelfSkill } from '@daemon/console/skill'
import type { KernelClient } from '@daemon/core'
import type { RawTool } from './dsh-seams.ts'
import type { CurrentMessage } from './reply-tool.ts'
import { tool } from './tool.ts'

/**
 * The owner's Desk can look at daemon itself and ask to change it. `daemon_status` reads the live
 * state (memory, learning, Evolve) or the settings (Policy); `config_change` proposes a settings
 * change, which the kernel sends the owner as every changed value with Apply / Discard buttons;
 * `platform_change` does the same for a chat platform's bot tokens and `gateway.yaml` settings.
 * The Desk never changes a setting itself: the press does.
 */
export function selfTools(kernel: KernelClient, personId: string, current: () => CurrentMessage | undefined, answered: (triggerId: string) => void): RawTool[] {
  return [
    tool('daemon_status', [
      'Check what daemon (you) can do right now and how it is set up, before answering any question about your own abilities, memory, learning, self-improvement or settings.',
      'section "capabilities": everything daemon can do and which tool or command does it; read it before saying you cannot do something or explaining what you are.',
      'section "overview" (default): memory, learning, self-improvement, routines, as they are now.',
      'section "config": the settings (Policy), whole or at a dotted path such as learner.enabled or gateway.wordCaps.',
      'section "scorecard": the last 7 days of numbers (work delivered, first pass, questions, environment errors) against the weeks before.',
      'section "sites": the folders daemon works on and the machines linked to it, with each folder another machine offers as <machine>:<folder> (the form ticket_create takes).',
      'section "platforms": the chat platforms (Telegram, Discord, Slack, email, GitHub): on or off, connection state, settings, which tokens are saved (never their values) and setup steps.',
    ].join(' '), {
      section: { type: 'string', enum: ['capabilities', 'overview', 'config', 'scorecard', 'platforms', 'sites'] },
      path: { type: 'string', description: 'With config: a dotted path; leave out for all settings.' },
    }, [], async (args) => {
      if (args.section === 'capabilities') return { capabilities: readSelfSkill().body }
      if (args.section === 'scorecard') return kernel.call('score.render', {})
      if (args.section === 'platforms') return kernel.call('gateway.platforms', {})
      if (args.section === 'sites') return kernel.call('sites.view', {})
      if (args.section === 'config') {
        return kernel.call('policy.view', typeof args.path === 'string' && args.path !== '' ? { path: args.path } : {})
      }
      return kernel.call('self.status', { personId })
    }, current),

    tool('config_change', [
      'Propose a change to daemon\'s settings when the owner asks for one. Give the change as a partial settings object in JSON, for example {"learner":{"enabled":true,"mode":"efficient"}} (learning modes: low, efficient, high, custom) or {"gateway":{"wordCaps":{"answer":150}}}; read the current values with daemon_status first.',
      'The owner gets every changed value with Apply / Discard buttons; nothing changes until they press Apply. That message is your whole reply to this request, so send nothing else for it.',
    ].join(' '), {
      patch: { type: 'string', description: 'JSON object: only the settings to change, nested by section.' },
      summary: { type: 'string', description: 'One line: what the change does.' },
    }, ['patch', 'summary'], async (args, message) => {
      let patch: unknown
      try {
        patch = JSON.parse(String(args.patch))
      } catch {
        throw new Error('patch must be a JSON object')
      }
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch must be a JSON object')
      const { changeId } = await kernel.call('policy.changePropose', { triggerId: message.triggerId, patch: patch as Record<string, unknown>, summary: String(args.summary) })
      answered(message.triggerId)
      return { proposed: true, changeId, note: 'The owner has the change with Apply / Discard buttons. Do not send another message for this request.' }
    }, current),

    tool('platform_change', [
      'Propose connecting, changing or turning off a chat platform when the owner asks: save a bot token or password the owner gave you, change its settings in gateway.yaml, or turn it on or off. Read daemon_status section "platforms" first for the secret keys and settings each platform has.',
      'Secret keys: telegram tokenRef; discord tokenRef; slack botTokenRef (xoxb-) and appTokenRef (xapp-); email passwordRef; github tokenRef and webhookSecretRef. Settings: discord freeResponseChannels (list of channel ids); email address, user, imap {host}, smtp {host}; github port.',
      'The owner gets every changed value (secrets only by length and last characters) with Apply / Discard buttons; nothing changes until they press Apply, and then the platform reconnects at once. That message is your whole reply to this request, so send nothing else for it. Never repeat a secret back in a message.',
    ].join(' '), {
      platform: { type: 'string', enum: ['telegram', 'discord', 'slack', 'email', 'github'] },
      enabled: { type: 'boolean', description: 'Turn the platform on (true) or off (false); leave out to keep it as it is.' },
      secrets: { type: 'string', description: 'JSON object of secret key to value, e.g. {"tokenRef":"123456:ABC..."}; leave out to keep the saved ones.' },
      settings: { type: 'string', description: 'JSON object of plain settings, e.g. {"address":"me@example.com"}; leave out to keep them.' },
      summary: { type: 'string', description: 'One line: what the change does, without any secret.' },
    }, ['platform', 'summary'], async (args, message) => {
      const json = (name: string): Record<string, unknown> | undefined => {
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
      const secrets = json('secrets')
      const settings = json('settings')
      const change = {
        platform: String(args.platform) as 'telegram' | 'discord' | 'slack' | 'email' | 'github',
        ...typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {},
        ...secrets ? { secrets: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, String(v)])) } : {},
        ...settings ? { settings } : {},
      }
      const { changeId } = await kernel.call('gateway.platformPropose', { triggerId: message.triggerId, change, summary: String(args.summary) })
      answered(message.triggerId)
      return { proposed: true, changeId, note: 'The owner has the change with Apply / Discard buttons. Do not send another message for this request.' }
    }, current),
  ]
}

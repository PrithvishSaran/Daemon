import { z } from 'zod'

/**
 * The chat platforms the owner connects by token (`gateway.yaml`), shared by setup's CLI, the
 * panel's Platforms card and the kernel that applies a change. Secrets are named here by their
 * `gateway.yaml` key and default credential ref; their values never pass through this module.
 */

export const PLATFORM_IDS = ['telegram', 'discord', 'slack', 'email', 'github'] as const
export type PlatformId = typeof PLATFORM_IDS[number]

export interface PlatformSecretSpec {
  /** The `gateway.yaml` key that names the credential (never holds its value). */
  readonly key: string
  readonly ref: string
  readonly label: string
  /** A cheap shape check that catches a token pasted into the wrong field. */
  readonly shape?: { readonly pattern: string, readonly hint: string }
}

/** A plain setting under the platform's `gateway.yaml` section; `path` is relative to it. */
export interface PlatformFieldSpec {
  readonly path: readonly string[]
  readonly label: string
  readonly type: 'text' | 'number' | 'list'
}

export interface PlatformSpec {
  readonly id: PlatformId
  readonly label: string
  readonly steps: readonly string[]
  readonly secrets: readonly PlatformSecretSpec[]
  readonly fields: readonly PlatformFieldSpec[]
}

export const PLATFORMS: readonly PlatformSpec[] = [
  {
    id: 'telegram',
    label: 'Telegram',
    secrets: [{ key: 'tokenRef', ref: 'TELEGRAM_BOT_TOKEN', label: 'Telegram bot token', shape: { pattern: '^\\d{5,}:[A-Za-z0-9_-]{20,}$', hint: 'looks like 123456:ABC-...' } }],
    fields: [],
    steps: [
      'In Telegram, open a chat with @BotFather and send /newbot.',
      'Pick a display name and a username ending in "bot".',
      'BotFather replies with a token like 123456:ABC-... Copy it.',
      'Leave privacy mode on: in groups the bot then sees only commands and replies to it.',
    ],
  },
  {
    id: 'discord',
    label: 'Discord',
    secrets: [{ key: 'tokenRef', ref: 'DISCORD_BOT_TOKEN', label: 'Discord bot token' }],
    fields: [
      { path: ['servers'], label: 'Trusted servers (server ids, comma-separated); daemon ignores every other server', type: 'list' },
      { path: ['freeResponseChannels'], label: 'Channels where it answers without a mention (ids, comma-separated)', type: 'list' },
    ],
    steps: [
      'Open https://discord.com/developers/applications and create an application.',
      'Under Bot: reset and copy the token. Turn OFF "Public Bot" so only you can add it to servers.',
      'Under Bot > Privileged Gateway Intents: turn ON Message Content and Server Members.',
      'Under OAuth2 > URL Generator: scope "bot", permissions Send Messages, Read Message History, Attach Files; open the URL to add the bot to your server.',
      'daemon then asks you, once per server, whether to trust it (Inbox, or your chat); it ignores servers you do not trust.',
      'DM the bot once, then press "This is me" next to your account below, so daemon knows it is you.',
    ],
  },
  {
    id: 'slack',
    label: 'Slack',
    secrets: [
      { key: 'botTokenRef', ref: 'SLACK_BOT_TOKEN', label: 'Slack bot token', shape: { pattern: '^xoxb-', hint: 'starts with xoxb-' } },
      { key: 'appTokenRef', ref: 'SLACK_APP_TOKEN', label: 'Slack app-level token', shape: { pattern: '^xapp-', hint: 'starts with xapp-' } },
    ],
    fields: [],
    steps: [
      'Open https://api.slack.com/apps > Create New App > From scratch, in your workspace.',
      'Socket Mode: turn it on and create an app-level token with the connections:write scope (starts with xapp-).',
      'OAuth & Permissions > Bot Token Scopes: chat:write, files:write, commands, im:history, channels:history, groups:history, mpim:history.',
      'Event Subscriptions: turn on; Subscribe to bot events: message.im, message.channels, message.groups, message.mpim.',
      'Interactivity & Shortcuts: turn on (for buttons). Slash Commands (optional): create /daemon.',
      'App Home > Messages Tab: allow users to send messages to the app.',
      'Install App: install to the workspace and copy the Bot User OAuth Token (starts with xoxb-).',
      'In channels daemon should read, invite the bot: /invite @<bot name>.',
    ],
  },
  {
    id: 'email',
    label: 'Email',
    secrets: [{ key: 'passwordRef', ref: 'EMAIL_PASSWORD', label: 'mailbox password (an app password if the account has 2-step sign-in)' }],
    fields: [
      { path: ['address'], label: 'Address daemon reads and sends as', type: 'text' },
      { path: ['user'], label: 'Login name (usually the address)', type: 'text' },
      { path: ['imap', 'host'], label: 'IMAP host (port 993, TLS)', type: 'text' },
      { path: ['smtp', 'host'], label: 'SMTP host (port 465, TLS)', type: 'text' },
    ],
    steps: [
      'Use a mailbox just for daemon: it reads INBOX and marks what it stored as seen.',
      'The provider must offer IMAP on 993 and SMTP on 465, both implicit TLS; STARTTLS-only SMTP (587) does not work. Gmail: imap.gmail.com and smtp.gmail.com.',
      'With 2-step sign-in on, create an app password for it (Gmail: https://myaccount.google.com/apppasswords).',
      'Only mail that passes DKIM or SPF is trusted: after connecting, email daemon from your own address and add yourself as an owner account.',
    ],
  },
  {
    id: 'github',
    label: 'GitHub',
    secrets: [
      { key: 'tokenRef', ref: 'GITHUB_TOKEN', label: 'GitHub token' },
      { key: 'webhookSecretRef', ref: 'GITHUB_WEBHOOK_SECRET', label: 'webhook secret (the same text you put in the webhook form)' },
    ],
    fields: [{ path: ['port'], label: 'Local webhook port your tunnel forwards to', type: 'number' }],
    steps: [
      'Create a token for the account daemon comments as: fine-grained with Issues and Pull requests read and write on the repos (or a classic token with the repo scope).',
      'Start a tunnel to http://127.0.0.1:3092 (cloudflared, ngrok, ...) and copy its public https URL.',
      'In each repo: Settings > Webhooks > Add webhook: that URL, content type application/json, a secret you make up, events Issues, Issue comments and Pull requests.',
      'Address daemon with @<that account> in an issue, a pull request or a comment.',
    ],
  },
]

export function platformSpec(id: string): PlatformSpec | undefined {
  return PLATFORMS.find(p => p.id === id)
}

/**
 * One change to one platform. `secrets` maps a secret's `key` (e.g. `tokenRef`) to its new value;
 * `settings` holds plain `gateway.yaml` values under the platform (e.g. `{"imap":{"host":"..."}}`).
 */
export const PlatformChangeSchema = z.object({
  platform: z.enum(PLATFORM_IDS),
  enabled: z.boolean().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string(), z.string().min(1).max(4096)).optional(),
}).strict()
export type PlatformChange = z.infer<typeof PlatformChangeSchema>

export const PlatformStatusSchema = z.object({
  id: z.enum(PLATFORM_IDS),
  label: z.string(),
  enabled: z.boolean(),
  /** The adapter's state while it runs (`running`, `stopped (...)`), else `off`. */
  state: z.string(),
  settings: z.record(z.string(), z.unknown()),
  secrets: z.array(z.object({ key: z.string(), ref: z.string(), label: z.string(), set: z.boolean(), hint: z.string().optional() })),
  fields: z.array(z.object({ path: z.array(z.string()), label: z.string(), type: z.enum(['text', 'number', 'list']) })),
  steps: z.array(z.string()),
  /** Discord: the servers the bot is in, and whether the owner trusts each. */
  servers: z.array(z.object({ id: z.string(), name: z.string(), trusted: z.boolean() })).optional(),
  /** Accounts seen on this platform, newest first: the owner's own, and others the owner may claim as theirs. */
  accounts: z.array(z.object({
    accountId: z.string(),
    name: z.string().nullable(),
    owner: z.boolean(),
    lastSeenAt: z.string().nullable(),
    lastText: z.string().nullable(),
  })).optional(),
})
export type PlatformStatus = z.infer<typeof PlatformStatusSchema>

export const PlatformsViewSchema = z.object({
  credentialsFile: z.string(),
  platforms: z.array(PlatformStatusSchema),
})
export type PlatformsView = z.infer<typeof PlatformsViewSchema>

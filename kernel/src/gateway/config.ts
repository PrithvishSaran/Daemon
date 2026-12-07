import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DaemonPaths, GatewayAdapter } from '@daemon/contract'
import { DiscordAdapter } from '@daemon/adapter-discord'
import { EmailAdapter } from '@daemon/adapter-email'
import { GitHubAdapter } from '@daemon/adapter-github'
import { WebAdapter } from '@daemon/adapter-web'
import { LocalAdapter } from '@daemon/adapter-local'
import { SlackAdapter } from '@daemon/adapter-slack'
import { TelegramAdapter } from '@daemon/adapter-telegram'
import { parse } from 'yaml'
import { z } from 'zod'
import { credentialResolver } from '../credentials.ts'

/**
 * `<OS_HOME>/gateway.yaml`: which platforms the kernel connects to, and the names of their
 * credentials. No secret values: tokens live in the credential store under these names.
 */
const GatewayConfigSchema = z.object({
  credentialsFile: z.string().default(join(homedir(), '.dsh', '.credentials.yaml')),
  telegram: z.object({
    enabled: z.boolean().default(false),
    tokenRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('TELEGRAM_BOT_TOKEN'),
  }).strict().prefault({}),
  /** Chat by files in `<OS_HOME>/local/{inbox,outbox}`: no bot account needed. */
  local: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
  discord: z.object({
    enabled: z.boolean().default(false),
    tokenRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('DISCORD_BOT_TOKEN'),
    /** Server channels where the bot answers without being mentioned. */
    freeResponseChannels: z.array(z.string()).default([]),
    /** Servers (guild ids) the owner trusts; anything from another server is dropped by the adapter. */
    servers: z.array(z.string().regex(/^\d{5,25}$/)).default([]),
  }).strict().prefault({}),
  /** Socket Mode: a bot token for the Web API and an app-level token for the socket. */
  slack: z.object({
    enabled: z.boolean().default(false),
    botTokenRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('SLACK_BOT_TOKEN'),
    appTokenRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('SLACK_APP_TOKEN'),
  }).strict().prefault({}),
  /** IMAP in, SMTP out, both with implicit TLS (993, 465); the password lives in the credential store. */
  email: z.object({
    enabled: z.boolean().default(false),
    address: z.string().email().optional(),
    user: z.string().min(1).optional(),
    passwordRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('EMAIL_PASSWORD'),
    imap: z.object({ host: z.string().min(1).default('imap.example.com'), port: z.number().int().positive().default(993) }).strict().prefault({}),
    smtp: z.object({ host: z.string().min(1).default('smtp.example.com'), port: z.number().int().positive().default(465) }).strict().prefault({}),
  }).strict().prefault({}),
  /** The owner's chat in daemon's panel (token-gated, loopback). */
  web: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
  /** Signed webhooks on loopback (the owner's tunnel forwards to it); comments through the REST API. */
  github: z.object({
    enabled: z.boolean().default(false),
    port: z.number().int().positive().default(3092),
    tokenRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('GITHUB_TOKEN'),
    webhookSecretRef: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('GITHUB_WEBHOOK_SECRET'),
  }).strict().prefault({}),
}).strict()

export type GatewayConfig = z.output<typeof GatewayConfigSchema>

export function gatewayConfigPath(paths: DaemonPaths): string {
  return join(paths.osHome, 'gateway.yaml')
}

export function loadGatewayConfig(paths: DaemonPaths): GatewayConfig {
  const file = gatewayConfigPath(paths)
  return parseGatewayConfig(existsSync(file) ? parse(readFileSync(file, 'utf8')) ?? {} : {})
}

/** Validates a `gateway.yaml` document; throws the schema's issues for a file the kernel would refuse at boot. */
export function parseGatewayConfig(document: unknown): GatewayConfig {
  return GatewayConfigSchema.parse(document)
}

export function buildAdapters(config: GatewayConfig, paths: DaemonPaths): GatewayAdapter[] {
  const adapters: GatewayAdapter[] = []
  if (config.local.enabled) adapters.push(new LocalAdapter({ dir: join(paths.osHome, 'local') }))
  if (config.telegram.enabled) {
    adapters.push(new TelegramAdapter({ token: credentialResolver(config.credentialsFile, config.telegram.tokenRef) }))
  }
  if (config.discord.enabled) {
    adapters.push(new DiscordAdapter({
      token: credentialResolver(config.credentialsFile, config.discord.tokenRef),
      freeResponseChannels: config.discord.freeResponseChannels,
      servers: config.discord.servers,
      receivedDir: paths.receivedDir,
    }))
  }
  if (config.slack.enabled) {
    adapters.push(new SlackAdapter({
      botToken: credentialResolver(config.credentialsFile, config.slack.botTokenRef),
      appToken: credentialResolver(config.credentialsFile, config.slack.appTokenRef),
    }))
  }
  if (config.email.enabled && config.email.address) {
    adapters.push(new EmailAdapter({
      address: config.email.address, user: config.email.user ?? config.email.address,
      password: credentialResolver(config.credentialsFile, config.email.passwordRef),
      imap: { ...config.email.imap, secure: true }, smtp: { ...config.email.smtp, secure: true },
    }))
  }
  if (config.web.enabled) adapters.push(new WebAdapter())
  if (config.github.enabled) {
    adapters.push(new GitHubAdapter({
      token: credentialResolver(config.credentialsFile, config.github.tokenRef),
      webhookSecret: credentialResolver(config.credentialsFile, config.github.webhookSecretRef),
      port: config.github.port,
    }))
  }
  return adapters
}

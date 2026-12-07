import { readFileSync } from 'node:fs'
import { type AdapterState, type GatewayAdapter, type InboundEvent, type OutboundMessage, splitMessage } from '@daemon/contract'
import { receiveFiles } from '@daemon/core'
import { type DcInteraction, type DcMessage, interactionToEvent, messageToEvent } from './map.ts'
import { DiscordError, DiscordRest, type DiscordRestOptions } from './rest.ts'

export { DiscordError } from './rest.ts'
export { interactionToEvent, messageToEvent } from './map.ts'

const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 } as const

/** GUILDS, GUILD_MEMBERS, GUILD_MESSAGES, DIRECT_MESSAGES, MESSAGE_CONTENT. */
export const INTENTS = (1 << 0) | (1 << 1) | (1 << 9) | (1 << 12) | (1 << 15)

const DISCORD_MESSAGE_LIMIT = 2000
/** Where Discord serves message attachments; a file anywhere else is not fetched. */
const FILE_HOSTS = ['cdn.discordapp.com', 'media.discordapp.net']
const BUTTONS_PER_ROW = 5
const MAX_TRACKED_CHANNELS = 100

/** Adapter state key: the servers the bot is in, `{ "<guild id>": "<name>" }` (the kernel offers each untrusted one to the owner). */
export const SERVERS_STATE = 'guilds'

export interface DiscordAdapterOptions extends DiscordRestOptions {
  /** Overrides `GET /gateway/bot` (tests). */
  readonly gatewayUrl?: string
  /** Guild channels where the bot answers without a mention (Policy). */
  readonly freeResponseChannels?: readonly string[]
  /**
   * The servers (guild ids) the owner trusts. Anyone who can invite the bot can add it to a server;
   * everything from a server not listed here is dropped before intake (nothing stored, no reply).
   * DMs are not affected.
   */
  readonly servers?: readonly string[]
  /** Where files sent with an addressed message are saved (`<os>/received`); without it they are only listed. */
  readonly receivedDir?: string
  /** Files above this are listed as not saved (default 25 MB). */
  readonly maxFileMb?: number
  /** Overrides `fetch` for attachment downloads (tests). */
  readonly fetchFile?: typeof fetch
  readonly maxBackoffMs?: number
  /** No dispatch for this long → reconnect (Hermes's event-silence check). */
  readonly silenceReconnectMs?: number
}

interface Session {
  readonly id: string
  readonly resumeUrl: string
}

/**
 * Discord through the Gateway WebSocket (no public URL). Heartbeats with zombie detection, resume
 * after a dropped connection, and **catch-up**: after a fresh session it fetches, per channel it has
 * seen, the messages posted since the last one it stored, so nothing sent while the laptop slept is
 * lost (the Gateway does not replay a dead session). Intake dedupe makes overlap harmless.
 *
 * Network errors never stop the adapter; a bad token or refused intents does.
 */
export class DiscordAdapter implements GatewayAdapter {
  readonly platform = 'discord'
  private readonly rest: DiscordRest
  private readonly options: DiscordAdapterOptions
  private botId: string | null = null
  private session: Session | null = null
  private seq: number | null = null
  /** Per server, the bot's own managed role(s): a mention of one addresses the bot. */
  private readonly botRoles = new Map<string, Set<string>>()
  /** Messages reach the sink in order, though one with files waits for its downloads. */
  private inbound: Promise<void> = Promise.resolve()

  constructor(options: DiscordAdapterOptions) {
    this.options = options
    this.rest = new DiscordRest(options)
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<void> {
    let backoff = 1000
    const maxBackoff = this.options.maxBackoffMs ?? 60_000
    while (!signal.aborted) {
      try {
        if (await this.connect(sink, signal, state)) backoff = 1000
      } catch (error) {
        if (error instanceof DiscordError && error.isFatal) throw error
      }
      if (signal.aborted) return
      await sleep(backoff, signal)
      backoff = Math.min(backoff * 2, maxBackoff)
    }
  }

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ platformMessageId: string }> {
    const parts = splitMessage(message.text, DISCORD_MESSAGE_LIMIT)
    let first: string | undefined
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1
      const path = `/channels/${message.platformChatId}/messages`
      const payload = {
        content: part,
        // Model-written text must never ping anyone.
        allowed_mentions: { parse: [], replied_user: false },
        ...(i === 0 && message.replyToPlatformMessageId
          ? { message_reference: { message_id: message.replyToPlatformMessageId, fail_if_not_exists: false } }
          : {}),
        ...(last && message.buttons.length > 0 ? { components: buttonRows(message.buttons) } : {}),
      }
      // Files ride on the last part, with the buttons, so the exchange stays one message.
      const sent = last && message.attachments.length > 0
        ? await this.rest.requestWithFiles<{ id: string }>(path, payload, message.attachments.map(a => ({ name: a.name, bytes: readFileSync(a.path) })), signal)
        : await this.rest.request<{ id: string }>('POST', path, payload, signal)
      first ??= sent.id
    }
    return { platformMessageId: first! }
  }

  /** One WebSocket connection. Resolves `true` if it got READY or RESUMED before it closed. */
  private async connect(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<boolean> {
    const token = this.rest.botToken()
    const base = this.session?.resumeUrl ?? this.options.gatewayUrl
      ?? (await this.rest.request<{ url: string }>('GET', '/gateway/bot', undefined, signal)).url
    const ws = new WebSocket(`${base}?v=10&encoding=json`)
    const silenceMs = this.options.silenceReconnectMs ?? 4 * 3_600_000

    return new Promise<boolean>((resolve, reject) => {
      let heartbeat: NodeJS.Timeout | undefined
      let lastAck = Date.now()
      let lastDispatch = Date.now()
      let ready = false
      const send = (op: number, d: unknown) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ op, d }))
      const beat = () => send(OP.HEARTBEAT, this.seq)
      const onAbort = () => ws.close(1000)
      signal.addEventListener('abort', onAbort, { once: true })

      ws.onmessage = (event) => {
        const payload = JSON.parse(String(event.data)) as { op: number, d: unknown, s: number | null, t: string | null }
        if (payload.s !== null && payload.s !== undefined) this.seq = payload.s
        switch (payload.op) {
          case OP.HELLO: {
            const interval = (payload.d as { heartbeat_interval: number }).heartbeat_interval
            heartbeat = setInterval(() => {
              // No ack for two intervals: a zombie connection. Silence: reconnect anyway.
              if (Date.now() - lastAck > interval * 2 || Date.now() - lastDispatch > silenceMs) ws.close(4900)
              else beat()
            }, interval)
            beat()
            if (this.session) send(OP.RESUME, { token, session_id: this.session.id, seq: this.seq })
            else send(OP.IDENTIFY, { token, intents: INTENTS, properties: { os: process.platform, browser: 'daemon', device: 'daemon' } })
            break
          }
          case OP.HEARTBEAT_ACK:
            lastAck = Date.now()
            break
          case OP.HEARTBEAT:
            beat()
            break
          case OP.RECONNECT:
            ws.close(4901)
            break
          case OP.INVALID_SESSION:
            if (payload.d !== true) {
              this.session = null
              this.seq = null
            }
            ws.close(4902)
            break
          case OP.DISPATCH:
            lastDispatch = Date.now()
            if (payload.t === 'READY') {
              const d = payload.d as { user: { id: string }, session_id: string, resume_gateway_url: string }
              this.botId = d.user.id
              this.session = { id: d.session_id, resumeUrl: d.resume_gateway_url }
              ready = true
              void this.catchUp(sink, signal, state).catch(() => {})
            } else if (payload.t === 'RESUMED') {
              ready = true
            } else {
              this.dispatch(payload.t, payload.d, sink, state)
            }
            break
        }
      }
      ws.onerror = () => {}
      ws.onclose = (event) => {
        clearInterval(heartbeat)
        signal.removeEventListener('abort', onAbort)
        if (event.code === 4004) return reject(new DiscordError(4004, 'authentication failed: the bot token is wrong or revoked'))
        if (event.code >= 4010 && event.code <= 4014) {
          return reject(new DiscordError(event.code, 'Discord refused the connection settings: enable the Message Content and Server Members intents for the bot in the Developer Portal'))
        }
        resolve(ready)
      }
    })
  }

  private dispatch(type: string | null, data: unknown, sink: (event: InboundEvent) => void, state: AdapterState): void {
    if (!this.botId) return
    if (type === 'GUILD_CREATE') {
      const guild = data as DcGuild
      this.botRoles.set(guild.id, new Set((guild.roles ?? []).filter(r => r.tags?.bot_id === this.botId).map(r => r.id)))
      setServer(state, guild.id, guild.name ?? guild.id)
    } else if (type === 'GUILD_DELETE') {
      // `unavailable` is an outage; without it the bot was removed from the server.
      const guild = data as { id: string, unavailable?: boolean }
      if (guild.unavailable !== true) setServer(state, guild.id, null)
    } else if (type === 'MESSAGE_CREATE') {
      const message = data as DcMessage
      if (!this.trusted(message.guild_id)) return
      const event = messageToEvent(message, this.botId, this.options.freeResponseChannels ?? [], this.rolesIn(message.guild_id))
      if (!event) return
      this.deliver(sink, event, message)
      remember(state, message.channel_id, message.id, message.guild_id ?? null)
    } else if (type === 'INTERACTION_CREATE') {
      const interaction = data as DcInteraction
      if (!this.trusted(interaction.guild_id)) return
      const event = interactionToEvent(interaction)
      if (!event) return
      // Acknowledge the press so Discord does not show "interaction failed"; the answer comes later.
      void this.rest.request('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 6 }).catch(() => {})
      sink(event)
    }
  }

  /**
   * Fetches, oldest first, what was posted in known channels since the last stored message. REST
   * messages carry no `guild_id`, so the channel's server comes from what was stored with it; a
   * channel stored without one (before servers were tracked) is skipped rather than read as a DM.
   */
  private async catchUp(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<void> {
    for (const [channelId, tracked] of Object.entries(trackedChannels(state))) {
      if (signal.aborted || !this.botId) return
      if (tracked.guild === undefined || (tracked.guild !== null && !this.trusted(tracked.guild))) continue
      const guild = tracked.guild
      const missed = await this.rest.request<DcMessage[]>('GET', `/channels/${channelId}/messages?after=${tracked.last}&limit=100`, undefined, signal)
      for (const message of missed.toSorted((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))) {
        const placed = guild === null ? message : { ...message, guild_id: guild }
        const event = messageToEvent(placed, this.botId, this.options.freeResponseChannels ?? [], this.rolesIn(placed.guild_id))
        if (event) this.deliver(sink, event, placed)
        remember(state, channelId, message.id, guild)
      }
    }
  }

  /**
   * Hands one message on after the ones before it. An addressed message's files are saved first
   * (only from Discord's own file hosts); a message nobody addressed to daemon keeps none.
   */
  private deliver(sink: (event: InboundEvent) => void, event: InboundEvent, message: DcMessage): void {
    const attachments = message.attachments ?? []
    const dir = this.options.receivedDir
    if (attachments.length === 0 || !event.addressedToAgent || dir === undefined) {
      this.inbound = this.inbound.then(() => sink(event))
      return
    }
    this.inbound = this.inbound.then(async () => {
      const files = await receiveFiles({
        dir, folder: `discord-${message.id}`, hosts: FILE_HOSTS, maxBytes: (this.options.maxFileMb ?? 25) * 1_048_576,
        ...this.options.fetchFile === undefined ? {} : { fetchImpl: this.options.fetchFile },
        files: attachments.map(a => ({ name: a.filename, bytes: a.size, url: a.url, ...a.content_type === undefined ? {} : { mediaType: a.content_type } })),
      }).catch(() => [])
      sink({ ...event, files })
    }).catch(() => {})
  }

  private trusted(guildId: string | undefined): boolean {
    return guildId === undefined || (this.options.servers ?? []).includes(guildId)
  }

  private rolesIn(guildId: string | undefined): ReadonlySet<string> {
    return (guildId === undefined ? undefined : this.botRoles.get(guildId)) ?? new Set()
  }
}

interface DcGuild {
  id: string
  name?: string
  roles?: Array<{ id: string, tags?: { bot_id?: string } }>
}

/** Records (or with `null`, forgets) one server the bot is in. */
function setServer(state: AdapterState, guildId: string, name: string | null): void {
  let servers: Record<string, string> = {}
  try {
    servers = JSON.parse(state.get(SERVERS_STATE) ?? '{}') as Record<string, string>
  } catch {}
  if (name === null ? !(guildId in servers) : servers[guildId] === name) return
  if (name === null) delete servers[guildId]
  else servers[guildId] = name
  state.set(SERVERS_STATE, JSON.stringify(servers))
}

function buttonRows(buttons: OutboundMessage['buttons']): unknown[] {
  const rows: unknown[] = []
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    rows.push({ type: 1, components: buttons.slice(i, i + BUTTONS_PER_ROW).map(b => ({ type: 2, style: 1, label: b.label, custom_id: b.id })) })
  }
  return rows
}

/** A channel's newest stored message and its server (`null` for a DM; `undefined` when stored before servers were tracked). */
interface Tracked { last: string, guild?: string | null }

function trackedChannels(state: AdapterState): Record<string, Tracked> {
  try {
    const raw = JSON.parse(state.get('channels') ?? '{}') as Record<string, string | Tracked>
    return Object.fromEntries(Object.entries(raw).map(([id, v]) => [id, typeof v === 'string' ? { last: v } : v]))
  } catch {
    return {}
  }
}

/** Remembers the newest message per channel (snowflakes grow), keeping the most recent channels. */
function remember(state: AdapterState, channelId: string, messageId: string, guild: string | null): void {
  const channels = trackedChannels(state)
  const previous = channels[channelId]
  if (previous && previous.guild !== undefined && BigInt(previous.last) >= BigInt(messageId)) return
  delete channels[channelId]
  channels[channelId] = { last: previous && BigInt(previous.last) > BigInt(messageId) ? previous.last : messageId, guild }
  const entries = Object.entries(channels).slice(-MAX_TRACKED_CHANNELS)
  state.set('channels', JSON.stringify(Object.fromEntries(entries)))
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

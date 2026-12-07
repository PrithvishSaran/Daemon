import type { InboundEvent } from '@daemon/contract'

/**
 * Slack Socket Mode frames → `InboundEvent`s. Only platform structure decides whether
 * daemon was addressed (a DM, or a `<@bot>` mention); shared messages and `>` quotes go to `quoted`,
 * never `text`. A Slack thread is a daemon Thread; a top-level channel message
 * starts its own. Commands arrive as the one slash command `/daemon <command> <args>`.
 */

export interface SlackFrame {
  readonly type: string
  readonly envelope_id?: string
  readonly payload?: Record<string, unknown>
}

export interface SlackMessage {
  readonly type: string
  readonly subtype?: string
  readonly channel: string
  readonly channel_type?: string
  readonly user?: string
  readonly bot_id?: string
  readonly text?: string
  readonly ts: string
  readonly thread_ts?: string
  readonly attachments?: ReadonlyArray<{ readonly text?: string, readonly fallback?: string, readonly author_name?: string, readonly is_share?: boolean }>
}

export interface BotIdentity {
  readonly userId: string
}

/** Message subtypes that are people writing; edits, joins and bot posts are not. */
const PERSON_SUBTYPES = new Set([undefined, 'thread_broadcast', 'file_share'])

export function toInboundEvent(frame: SlackFrame, bot: BotIdentity): InboundEvent | null {
  if (frame.type === 'events_api') return fromMessage(frame.payload?.event as SlackMessage | undefined, bot, frame.payload)
  if (frame.type === 'interactive') return fromAction(frame.payload)
  if (frame.type === 'slash_commands') return fromCommand(frame.payload, frame.envelope_id ?? '')
  return null
}

function fromMessage(event: SlackMessage | undefined, bot: BotIdentity, raw: unknown): InboundEvent | null {
  if (!event || event.type !== 'message' || !PERSON_SUBTYPES.has(event.subtype) || !event.user || event.bot_id || event.user === bot.userId) return null
  const dm = event.channel_type === 'im'
  const lines = decode(event.text ?? '').split('\n')
  const own = lines.filter(l => !l.startsWith('>')).join('\n').trim()
  const quotedLines = lines.filter(l => l.startsWith('>')).map(l => l.replace(/^>\s?/, ''))
  const quoted = [
    ...quotedLines.length > 0 ? [{ text: quotedLines.join('\n') }] : [],
    ...(event.attachments ?? []).filter(a => a.is_share || a.text).map(a => ({ text: decode(a.text ?? a.fallback ?? ''), ...a.author_name ? { author: a.author_name } : {} })),
  ]
  return {
    platform: 'slack',
    // Message and app_mention events for one message share channel and ts: one Envelope.
    platformEventId: `${event.channel}:${event.ts}`,
    account: { platformUserId: event.user, isBot: false },
    conversation: { platformChatId: event.channel, kind: dm ? 'dm' : event.channel_type === 'mpim' ? 'group' : 'channel', ...dm ? {} : { platformThreadId: event.thread_ts ?? event.ts } },
    addressedToAgent: dm || own.includes(`<@${bot.userId}>`),
    platformMessageId: event.ts,
    ...event.thread_ts && event.thread_ts !== event.ts ? { replyToPlatformMessageId: event.thread_ts } : {},
    text: own.replaceAll(`<@${bot.userId}>`, '').trim(),
    quoted,
    raw,
  }
}

function fromAction(payload: Record<string, unknown> | undefined): InboundEvent | null {
  if (payload?.type !== 'block_actions') return null
  const action = (payload.actions as Array<{ value?: string, action_id: string, action_ts: string }> | undefined)?.[0]
  const user = payload.user as { id: string } | undefined
  const channel = payload.channel as { id: string } | undefined
  const message = payload.message as { ts: string, thread_ts?: string } | undefined
  if (!action || !user || !channel) return null
  const dm = channel.id.startsWith('D')
  return {
    platform: 'slack',
    platformEventId: `action:${channel.id}:${action.action_ts}`,
    account: { platformUserId: user.id, isBot: false },
    conversation: { platformChatId: channel.id, kind: dm ? 'dm' : 'channel', ...!dm && message ? { platformThreadId: message.thread_ts ?? message.ts } : {} },
    addressedToAgent: true,
    text: '',
    quoted: [],
    command: { name: 'button', args: action.value ?? action.action_id },
    raw: payload,
  }
}

function fromCommand(payload: Record<string, unknown> | undefined, envelopeId: string): InboundEvent | null {
  if (!payload || typeof payload.user_id !== 'string' || typeof payload.channel_id !== 'string') return null
  const [name, ...rest] = String(payload.text ?? '').trim().split(/\s+/)
  const command = (name ?? '').replace(/^\//, '').toLowerCase()
  if (!/^[a-z][a-z0-9_]*$/.test(command)) return null
  return {
    platform: 'slack',
    platformEventId: `command:${String(payload.trigger_id ?? envelopeId)}`,
    account: { platformUserId: payload.user_id, isBot: false },
    conversation: { platformChatId: payload.channel_id, kind: payload.channel_id.startsWith('D') ? 'dm' : 'channel' },
    addressedToAgent: true,
    text: `/${command}${rest.length > 0 ? ` ${rest.join(' ')}` : ''}`,
    quoted: [],
    command: { name: command, args: rest.join(' ') },
    raw: payload,
  }
}

/** Slack escapes `&`, `<` and `>` in message text. */
function decode(text: string): string {
  return text.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&')
}

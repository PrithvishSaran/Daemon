import type { InboundEvent } from '@daemon/contract'

/** The parts of Telegram's types this adapter reads (core.telegram.org/bots/api). */
export interface TgUser { id: number, is_bot: boolean, first_name?: string, username?: string }
export interface TgChat { id: number, type: 'private' | 'group' | 'supergroup' | 'channel', title?: string }
export interface TgEntity { type: string, offset: number, length: number, user?: TgUser }
export interface TgMessage {
  message_id: number
  from?: TgUser
  chat: TgChat
  text?: string
  caption?: string
  entities?: TgEntity[]
  caption_entities?: TgEntity[]
  reply_to_message?: TgMessage
  quote?: { text: string }
  forward_origin?: unknown
  message_thread_id?: number
  is_topic_message?: boolean
}
export interface TgCallbackQuery { id: string, from: TgUser, message?: TgMessage, data?: string }
export interface TgUpdate { update_id: number, message?: TgMessage, callback_query?: TgCallbackQuery }

export interface BotIdentity { readonly id: number, readonly username: string }

const COMMAND_NAME = /^[a-z][a-z0-9_]*$/

/**
 * One Telegram update → one inbound event, or `null` for updates daemon does not handle.
 * `addressedToAgent` comes only from structure: a private chat, a mention entity, a reply to the
 * bot, or a command.
 */
export function toInboundEvent(update: TgUpdate, bot: BotIdentity): InboundEvent | null {
  if (update.callback_query) return fromButton(update, update.callback_query, bot)
  const m = update.message
  if (!m?.from) return null

  const text = m.text ?? m.caption ?? ''
  const entities = m.entities ?? m.caption_entities ?? []
  const command = parseCommand(text, entities, bot)
  const mentionsBot = entities.some(e =>
    (e.type === 'mention' && text.slice(e.offset, e.offset + e.length).toLowerCase() === `@${bot.username.toLowerCase()}`)
    || (e.type === 'text_mention' && e.user?.id === bot.id))
  const repliesToBot = m.reply_to_message?.from?.id === bot.id

  const quoted: Array<{ text: string, author?: string }> = []
  const replied = m.reply_to_message
  if (m.quote?.text) quoted.push({ text: m.quote.text, ...authorOf(replied?.from) })
  else if (replied && (replied.text ?? replied.caption)) quoted.push({ text: (replied.text ?? replied.caption)!, ...authorOf(replied.from) })
  const forwarded = m.forward_origin !== undefined
  if (forwarded && text) quoted.push({ text })

  return {
    platform: 'telegram',
    platformEventId: `${bot.id}:${update.update_id}`,
    account: accountOf(m.from),
    conversation: conversationOf(m),
    addressedToAgent: m.chat.type === 'private' || mentionsBot || repliesToBot || command !== undefined,
    platformMessageId: String(m.message_id),
    ...(replied ? { replyToPlatformMessageId: String(replied.message_id) } : {}),
    text: forwarded ? '' : command ? '' : text,
    quoted,
    ...(command ? { command } : {}),
    raw: update,
  }
}

function fromButton(update: TgUpdate, query: TgCallbackQuery, bot: BotIdentity): InboundEvent | null {
  if (!query.message || !query.data) return null
  return {
    platform: 'telegram',
    platformEventId: `${bot.id}:${update.update_id}`,
    account: accountOf(query.from),
    conversation: conversationOf(query.message),
    addressedToAgent: true,
    platformMessageId: String(query.message.message_id),
    text: '',
    quoted: [],
    command: { name: 'button', args: query.data },
    raw: update,
  }
}

/** `/name@bot args` at the start of the message; a command for another bot is not ours. */
function parseCommand(text: string, entities: TgEntity[], bot: BotIdentity): InboundEvent['command'] {
  const first = entities[0]
  if (first?.type !== 'bot_command' || first.offset !== 0) return undefined
  const [name, target] = text.slice(1, first.length).split('@')
  if (target && target.toLowerCase() !== bot.username.toLowerCase()) return undefined
  const lower = (name ?? '').toLowerCase()
  if (!COMMAND_NAME.test(lower)) return undefined
  return { name: lower, args: text.slice(first.length).trim() }
}

function accountOf(user: TgUser): InboundEvent['account'] {
  const displayName = user.username ? `@${user.username}` : user.first_name
  return { platformUserId: String(user.id), isBot: user.is_bot, ...(displayName ? { displayName } : {}) }
}

function authorOf(user: TgUser | undefined): { author?: string } {
  const name = user?.username ? `@${user.username}` : user?.first_name
  return name ? { author: name } : {}
}

function conversationOf(m: TgMessage): InboundEvent['conversation'] {
  const kind = m.chat.type === 'private' ? 'dm' : m.chat.type === 'channel' ? 'channel' : 'group'
  return {
    platformChatId: String(m.chat.id),
    kind,
    ...(m.is_topic_message && m.message_thread_id ? { platformThreadId: String(m.message_thread_id) } : {}),
    ...(m.chat.title ? { title: m.chat.title } : {}),
  }
}

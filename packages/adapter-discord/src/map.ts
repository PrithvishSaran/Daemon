import type { InboundEvent } from '@daemon/contract'

/** The parts of Discord's objects this adapter reads (discord.com/developers/docs). */
export interface DcUser { id: string, username?: string, global_name?: string | null, bot?: boolean }
export interface DcMessage {
  id: string
  channel_id: string
  guild_id?: string
  author: DcUser
  content: string
  mentions?: DcUser[]
  /** Role ids mentioned: picking the bot's own role from Discord's @ list pings it this way. */
  mention_roles?: string[]
  referenced_message?: DcMessage | null
  message_snapshots?: Array<{ message: { content: string } }>
  attachments?: DcAttachment[]
}
export interface DcAttachment { id: string, filename: string, size: number, url: string, content_type?: string }
export interface DcInteraction {
  id: string
  token: string
  type: number
  channel_id: string
  guild_id?: string
  user?: DcUser
  member?: { user: DcUser }
  message?: { id: string }
  data?: { custom_id?: string }
}

const COMMAND = /^\/([a-z][a-z0-9_]*)(?:\s+([\s\S]*))?$/i
const INTERACTION_COMPONENT = 3

/**
 * One MESSAGE_CREATE → one inbound event. Addressed: a DM, an @mention of the bot (or
 * of its own role, which Discord lists beside it in the @ menu), a reply to the bot, or a channel the
 * owner made free-response. A message that mentions other people but not the bot is not addressed.
 */
export function messageToEvent(m: DcMessage, botId: string, freeResponseChannels: readonly string[], botRoleIds: ReadonlySet<string> = new Set()): InboundEvent | null {
  if (m.author.id === botId) return null
  const isDm = m.guild_id === undefined
  const mentionsBot = (m.mentions ?? []).some(u => u.id === botId) || (m.mention_roles ?? []).some(r => botRoleIds.has(r))
  const repliesToBot = m.referenced_message?.author.id === botId
  let text = m.content.replace(new RegExp(`<@!?${botId}>`, 'g'), '')
  for (const role of botRoleIds) text = text.replaceAll(`<@&${role}>`, '')
  text = text.trim()
  const command = COMMAND.exec(text)

  const quoted: Array<{ text: string, author?: string }> = []
  if (m.referenced_message?.content) quoted.push({ text: m.referenced_message.content, ...authorOf(m.referenced_message.author) })
  for (const snapshot of m.message_snapshots ?? []) if (snapshot.message.content) quoted.push({ text: snapshot.message.content })

  return {
    platform: 'discord',
    platformEventId: `msg:${m.id}`,
    account: accountOf(m.author),
    conversation: { platformChatId: m.channel_id, kind: isDm ? 'dm' : 'group' },
    addressedToAgent: isDm || mentionsBot || repliesToBot || freeResponseChannels.includes(m.channel_id),
    platformMessageId: m.id,
    ...(m.referenced_message ? { replyToPlatformMessageId: m.referenced_message.id } : {}),
    text: command ? '' : text,
    quoted,
    ...(command ? { command: { name: command[1]!.toLowerCase(), args: (command[2] ?? '').trim() } } : {}),
    raw: m,
  }
}

/** A button press (component interaction) → the `button` command. */
export function interactionToEvent(i: DcInteraction): InboundEvent | null {
  const user = i.user ?? i.member?.user
  if (i.type !== INTERACTION_COMPONENT || !user || !i.data?.custom_id) return null
  return {
    platform: 'discord',
    platformEventId: `int:${i.id}`,
    account: accountOf(user),
    conversation: { platformChatId: i.channel_id, kind: i.guild_id === undefined ? 'dm' : 'group' },
    addressedToAgent: true,
    ...(i.message ? { platformMessageId: i.message.id } : {}),
    text: '',
    quoted: [],
    command: { name: 'button', args: i.data.custom_id },
    raw: i,
  }
}

function accountOf(user: DcUser): InboundEvent['account'] {
  const displayName = user.global_name ?? user.username
  return { platformUserId: user.id, isBot: user.bot === true, ...(displayName ? { displayName } : {}) }
}

function authorOf(user: DcUser): { author?: string } {
  const name = user.global_name ?? user.username
  return name ? { author: name } : {}
}

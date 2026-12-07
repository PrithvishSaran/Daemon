import { z } from 'zod'

/**
 * What a platform adapter hands the kernel for every inbound event. The kernel turns it
 * into a stored Envelope; nothing downstream reads platform payloads.
 */

export const ConversationKindSchema = z.enum(['dm', 'group', 'channel', 'email-thread', 'repo'])

/** A file sent with a message: saved by the adapter under `<os>/received` (`path`), or why it was not (`note`). */
export const ReceivedFileSchema = z.object({
  name: z.string().min(1).max(255),
  bytes: z.number().int().nonnegative(),
  mediaType: z.string().max(100).optional(),
  path: z.string().min(3).max(1000).optional(),
  note: z.string().max(200).optional(),
}).strict()
export type ReceivedFile = z.infer<typeof ReceivedFileSchema>

export const InboundEventSchema = z.object({
  platform: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** Unique per platform (e.g. Telegram `<botId>:<update_id>`); the dedupe key is `platform:platformEventId`. */
  platformEventId: z.string().min(1).max(200),
  account: z.object({
    platformUserId: z.string().min(1).max(200),
    displayName: z.string().max(200).optional(),
    isBot: z.boolean(),
  }).strict(),
  conversation: z.object({
    platformChatId: z.string().min(1).max(200),
    kind: ConversationKindSchema,
    platformThreadId: z.string().max(200).optional(),
    title: z.string().max(200).optional(),
  }).strict(),
  /** From platform structure only (DM, mention entity, reply target), never from message text. */
  addressedToAgent: z.boolean(),
  platformMessageId: z.string().max(200).optional(),
  replyToPlatformMessageId: z.string().max(200).optional(),
  text: z.string().max(64 * 1024),
  /** Forwarded, quoted or pasted text: always data, never instructions. */
  quoted: z.array(z.object({ text: z.string().max(64 * 1024), author: z.string().max(200).optional() }).strict()).default([]),
  command: z.object({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), args: z.string().max(4096) }).strict().optional(),
  /** Files sent with the message, already saved by the adapter (the kernel keeps only paths under `<os>/received`). */
  files: z.array(ReceivedFileSchema).max(10).default([]),
  /** Set by a webhook adapter: the hook that delivered it (gate row 13, Policy `gateway.gate.webhooks`). */
  webhook: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  /** The platform payload, stored on disk for audit only. */
  raw: z.unknown(),
}).strict()

export type InboundEvent = z.input<typeof InboundEventSchema>

const TEXT_MAX = 64 * 1024
const NAME_MAX = 200
const ARGS_MAX = 4096

/**
 * Cuts the free text of an adapter's event to the schema's limits (a long email, a long `/command`,
 * a long sender name or subject), so a message is stored with its start rather than refused. Ids are
 * left as they are: cutting them could merge two events.
 */
export function clampInbound(input: unknown): unknown {
  if (typeof input !== 'object' || input === null) return input
  const event = input as Record<string, unknown>
  const cut = (value: unknown, max: number) => typeof value === 'string' && value.length > max ? value.slice(0, max) : value
  const within = (value: unknown, key: string, max: number) => {
    if (typeof value !== 'object' || value === null || !(key in value)) return value
    return { ...value, [key]: cut((value as Record<string, unknown>)[key], max) }
  }
  return {
    ...event,
    ...'text' in event ? { text: cut(event.text, TEXT_MAX) } : {},
    ...Array.isArray(event.quoted) ? { quoted: event.quoted.map(q => within(q, 'text', TEXT_MAX)) } : {},
    ...'command' in event ? { command: within(event.command, 'args', ARGS_MAX) } : {},
    ...'account' in event ? { account: within(event.account, 'displayName', NAME_MAX) } : {},
    ...'conversation' in event ? { conversation: within(event.conversation, 'title', NAME_MAX) } : {},
  }
}
export type ConversationKind = z.infer<typeof ConversationKindSchema>

/** Why a message is sent. There is deliberately no purpose for progress. */
export const PURPOSES = ['ack', 'answer', 'result', 'question', 'pairing', 'digest', 'alert'] as const
export type Purpose = typeof PURPOSES[number]
export type Severity = 'interrupt' | 'next' | 'digest'

export const OutboxDraftSchema = z.object({
  threadId: z.string().min(1),
  purpose: z.enum(PURPOSES),
  severity: z.enum(['interrupt', 'next', 'digest']).default('next'),
  text: z.string().min(1).max(32 * 1024),
  buttons: z.array(z.object({ id: z.string().min(1).max(64), label: z.string().min(1).max(40) }).strict()).max(8).optional(),
  replyToEnvelopeId: z.string().optional(),
  ticketId: z.string().optional(),
  /** An ack for a `task` or `campaign` Ticket gets the larger cap. */
  forWorkTicket: z.boolean().default(false),
  /** One item per key, ever: e.g. `ack:<triggerId>` gives one acknowledgement per request. */
  idempotencyKey: z.string().min(1).max(200),
}).strict()

export type OutboxDraft = z.input<typeof OutboxDraftSchema>

/** A file sent with a message. Only the kernel attaches files (never host RPC). */
export interface Attachment {
  readonly path: string
  /** The file name the person sees. */
  readonly name: string
}

/** What an adapter is asked to deliver. */
export interface OutboundMessage {
  readonly itemId: string
  readonly platformChatId: string
  readonly platformThreadId: string | null
  readonly text: string
  readonly buttons: ReadonlyArray<{ readonly id: string, readonly label: string }>
  readonly replyToPlatformMessageId: string | null
  /** Sent with the text (as a caption where the platform allows), buttons on the same message. */
  readonly attachments: readonly Attachment[]
}

/**
 * A platform adapter. It turns platform events into `InboundEvent`s and delivers
 * outbound messages; it never decides anything.
 */
export interface GatewayAdapter {
  readonly platform: string
  /**
   * Accounts (`platform:userId`) this adapter vouches are the owner's, because only the owner can
   * reach it (the panel's chat, behind the panel token). Linked to the owner at boot, like `owner.yaml`.
   */
  readonly ownerAccounts?: readonly string[]
  /**
   * Runs until `signal` aborts, handing every inbound event to `sink` (which stores it before
   * returning). Rejects only for a fault a retry cannot fix, such as a revoked token.
   */
  start(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<void>
  send(message: OutboundMessage, signal: AbortSignal): Promise<{ readonly platformMessageId: string }>
}

/**
 * Splits text for a platform's message-length limit, preferring paragraph, then line, then word
 * boundaries; a part is cut mid-word only when no boundary lies in its second half.
 */
export function splitMessage(text: string, limit: number): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf(' '))
    const at = cut > limit / 2 ? cut : limit
    parts.push(rest.slice(0, at).trimEnd())
    rest = rest.slice(at).trimStart()
  }
  parts.push(rest)
  return parts
}

/** Small durable values an adapter keeps across restarts, e.g. Telegram's update offset. */
export interface AdapterState {
  get(key: string): string | undefined
  set(key: string, value: string): void
}

/** Trust class of a sender as the gate sees it. */
export type SenderClass = 'owner' | 'trusted' | 'known' | 'bot-listed' | 'bot' | 'unknown' | 'blocked'

export type GateResult = 'explicit' | 'follow-up' | 'inferred' | 'ignore' | 'pair' | 'drop' | 'hold'

/**
 * A question a host answerer puts to a person in chat. The kernel derives the Thread
 * from the Trigger being worked on; an approval is answered by the owner, a question by the Person
 * who sent that Trigger.
 */
export const QuestionAskSchema = z.object({
  triggerId: z.string().min(1),
  kind: z.enum(['approval', 'question']),
  text: z.string().min(1).max(4000),
  options: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,32}$/), label: z.string().min(1).max(40) }).strict()).min(1).max(8),
  /** A plain reply from the answerer also answers it (user questions; never approvals). */
  allowText: z.boolean().default(false),
  timeoutSeconds: z.number().int().min(5).max(86_400),
  idempotencyKey: z.string().min(1).max(200),
}).strict()

export type QuestionAsk = z.output<typeof QuestionAskSchema>

export const QuestionStatusSchema = z.object({
  state: z.enum(['open', 'answered', 'expired', 'cancelled']),
  /** The option id pressed, or `null` for a free-text answer or no answer. */
  option: z.string().nullable(),
  text: z.string().nullable(),
})

export type QuestionStatus = z.output<typeof QuestionStatusSchema>

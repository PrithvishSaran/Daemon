import { readFileSync } from 'node:fs'
import { type AdapterState, type GatewayAdapter, type InboundEvent, type OutboundMessage, splitMessage } from '@daemon/contract'
import { TelegramApi, type TelegramApiOptions, TelegramError } from './api.ts'
import { type BotIdentity, type TgUpdate, toInboundEvent } from './map.ts'

export { TelegramError } from './api.ts'
export { toInboundEvent } from './map.ts'

const TELEGRAM_MESSAGE_LIMIT = 4096
const TELEGRAM_CAPTION_LIMIT = 1024

export interface TelegramAdapterOptions extends TelegramApiOptions {
  /** Long-poll timeout in seconds. */
  readonly pollTimeoutSeconds?: number
  /** Longest wait between reconnect attempts after network errors. */
  readonly maxBackoffMs?: number
}

/**
 * Telegram through Bot API long polling: no public URL needed. Unlike Hermes, pending
 * updates are kept across restarts: the offset is persisted and only advanced after the kernel has
 * stored the update, so messages sent while the laptop slept are processed in order.
 *
 * Network errors never stop the adapter (a laptop wakes without Wi-Fi); it retries with backoff. Only
 * an auth failure (a revoked token) ends `start()`, which the kernel reports to the owner.
 */
export class TelegramAdapter implements GatewayAdapter {
  readonly platform = 'telegram'
  private readonly api: TelegramApi
  private readonly pollTimeoutSeconds: number
  private readonly maxBackoffMs: number
  private bot: BotIdentity | null = null

  constructor(options: TelegramAdapterOptions) {
    this.api = new TelegramApi(options)
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? 30
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<void> {
    let backoff = 1000
    while (!signal.aborted) {
      try {
        this.bot ??= await this.identify(signal)
        const offset = Number(state.get('offset') ?? 0)
        const updates = await this.api.call<TgUpdate[]>('getUpdates', {
          ...(offset > 0 ? { offset } : {}),
          timeout: this.pollTimeoutSeconds,
          allowed_updates: ['message', 'callback_query'],
        }, signal)
        for (const update of updates) {
          const event = toInboundEvent(update, this.bot)
          if (event) sink(event)
          if (update.callback_query) void this.api.call('answerCallbackQuery', { callback_query_id: update.callback_query.id }).catch(() => {})
          state.set('offset', String(update.update_id + 1))
        }
        backoff = 1000
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof TelegramError && error.isAuthFailure) throw error
        await sleep(error instanceof TelegramError && error.retryAfter ? error.retryAfter * 1000 : backoff, signal)
        backoff = Math.min(backoff * 2, this.maxBackoffMs)
      }
    }
  }

  /**
   * Text, then files. A short text with one file goes as one message (the file with the text as its
   * caption); buttons always sit on the last message.
   */
  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ platformMessageId: string }> {
    const files = message.attachments
    const captioned = files.length === 1 && message.text.length <= TELEGRAM_CAPTION_LIMIT
    const parts = captioned ? [] : splitMessage(message.text, TELEGRAM_MESSAGE_LIMIT)
    const total = parts.length + files.length
    const common = (i: number) => ({
      chat_id: message.platformChatId,
      ...(message.platformThreadId ? { message_thread_id: Number(message.platformThreadId) } : {}),
      ...(i === 0 && message.replyToPlatformMessageId
        ? { reply_parameters: { message_id: Number(message.replyToPlatformMessageId), allow_sending_without_reply: true } }
        : {}),
      ...(i === total - 1 && message.buttons.length > 0
        ? { reply_markup: { inline_keyboard: [message.buttons.map(b => ({ text: b.label, callback_data: b.id }))] } }
        : {}),
    })
    let first: string | undefined
    for (const [i, part] of parts.entries()) {
      const sent = await this.api.call<{ message_id: number }>('sendMessage', { ...common(i), text: part }, signal)
      first ??= String(sent.message_id)
    }
    for (const [j, file] of files.entries()) {
      const i = parts.length + j
      const sent = await this.api.callWithFile<{ message_id: number }>('sendDocument', {
        ...common(i), ...(captioned ? { caption: message.text } : {}),
      }, { field: 'document', name: file.name, bytes: readFileSync(file.path) }, signal)
      first ??= String(sent.message_id)
    }
    return { platformMessageId: first! }
  }

  private async identify(signal: AbortSignal): Promise<BotIdentity> {
    const me = await this.api.call<{ id: number, username: string }>('getMe', {}, signal)
    return { id: me.id, username: me.username }
  }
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

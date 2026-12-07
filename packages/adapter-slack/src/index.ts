import { readFileSync } from 'node:fs'
import { type AdapterState, type GatewayAdapter, type InboundEvent, type OutboundMessage, splitMessage } from '@daemon/contract'
import { SlackApi, type SlackApiOptions, SlackError } from './api.ts'
import { type BotIdentity, type SlackFrame, toInboundEvent } from './map.ts'

export { SlackError } from './api.ts'
export { toInboundEvent } from './map.ts'

/** Slack's section text limit; longer replies are split into several messages. */
const SLACK_TEXT_LIMIT = 3000

export interface SlackAdapterOptions extends SlackApiOptions {
  /** Longest wait between reconnect attempts after network errors. */
  readonly maxBackoffMs?: number
}

/**
 * Slack through Socket Mode: `apps.connections.open` with the app-level token
 * gives a WebSocket URL; every frame with an `envelope_id` is acknowledged after the kernel has
 * stored it, so Slack redelivers anything not stored. Slack refreshes the socket with `disconnect`;
 * the adapter reconnects. Network errors never stop it; a bad token does.
 */
export class SlackAdapter implements GatewayAdapter {
  readonly platform = 'slack'
  private readonly api: SlackApi
  private readonly maxBackoffMs: number
  private bot: BotIdentity | null = null

  constructor(options: SlackAdapterOptions) {
    this.api = new SlackApi(options)
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal, _state: AdapterState): Promise<void> {
    let backoff = 1000
    while (!signal.aborted) {
      try {
        this.bot ??= { userId: (await this.api.call<{ user_id: string }>('auth.test', {}, signal)).user_id }
        const { url } = await this.api.call<{ url: string }>('apps.connections.open', {}, signal, 'app')
        if (await this.connection(url, sink, signal)) backoff = 1000
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof SlackError && error.isAuthFailure) throw error
      }
      if (signal.aborted) return
      await sleep(backoff, signal)
      backoff = Math.min(backoff * 2, this.maxBackoffMs)
    }
  }

  /** One socket. Resolves `true` if Slack said hello before it closed. */
  private connection(url: string, sink: (event: InboundEvent) => void, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(url)
      let hello = false
      const close = () => ws.close()
      signal.addEventListener('abort', close, { once: true })
      ws.addEventListener('message', (message) => {
        let frame: SlackFrame
        try {
          frame = JSON.parse(String(message.data)) as SlackFrame
        } catch {
          return
        }
        if (frame.type === 'hello') hello = true
        if (frame.type === 'disconnect') return ws.close()
        const event = this.bot ? toInboundEvent(frame, this.bot) : null
        // Stored first, then acknowledged: a frame the kernel did not store is redelivered.
        if (event) sink(event)
        if (frame.envelope_id) ws.send(JSON.stringify({ envelope_id: frame.envelope_id }))
      })
      ws.addEventListener('close', () => {
        signal.removeEventListener('abort', close)
        resolve(hello)
      })
      ws.addEventListener('error', () => ws.close())
    })
  }

  /**
   * Text in parts, buttons as a Block Kit actions block on the last part, files through the
   * external upload flow into the same conversation and thread.
   */
  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ platformMessageId: string }> {
    const thread = message.platformThreadId ?? undefined
    const parts = splitMessage(message.text, SLACK_TEXT_LIMIT)
    let first: string | undefined
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1 && message.buttons.length > 0
      const sent = await this.api.call<{ ts: string }>('chat.postMessage', {
        channel: message.platformChatId, text: part, ...thread ? { thread_ts: thread } : {},
        ...last ? {
          blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: part } },
            { type: 'actions', elements: message.buttons.map(b => ({ type: 'button', action_id: b.id, value: b.id, text: { type: 'plain_text', text: b.label } })) },
          ],
        } : {},
      }, signal)
      first ??= sent.ts
    }
    for (const file of message.attachments) {
      const bytes = readFileSync(file.path)
      const target = await this.api.call<{ upload_url: string, file_id: string }>('files.getUploadURLExternal', { filename: file.name, length: bytes.length }, signal)
      await this.api.upload(target.upload_url, bytes, signal)
      await this.api.call('files.completeUploadExternal', { files: [{ id: target.file_id, title: file.name }], channel_id: message.platformChatId, ...thread ? { thread_ts: thread } : {} }, signal)
    }
    return { platformMessageId: first! }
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

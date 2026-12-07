import type { GatewayAdapter, InboundEvent, OutboundMessage } from '@daemon/contract'

export interface FakeMessage {
  readonly from: string
  readonly text: string
  readonly chat?: string
  readonly kind?: 'dm' | 'group'
  readonly addressed?: boolean
  readonly isBot?: boolean
  readonly quoted?: InboundEvent['quoted']
  readonly command?: InboundEvent['command']
  readonly title?: string
  readonly webhook?: string
  /** Files already saved, as an adapter that downloads them would hand them on. */
  readonly files?: InboundEvent['files']
}

/**
 * An in-memory chat platform. Tests call `receive()` to play a person writing, read `sent` to see
 * what daemon delivered, and set `failNextSends` to simulate a platform outage.
 */
export class FakeAdapter implements GatewayAdapter {
  readonly platform: string
  readonly sent: OutboundMessage[] = []
  failNextSends = 0
  private sink: ((event: InboundEvent) => void) | null = null
  private eventCounter = 0

  constructor(platform = 'fake') {
    this.platform = platform
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal): Promise<void> {
    this.sink = sink
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    this.sink = null
  }

  /** A person writes. Returns the platform event id, so a test can replay the same event. */
  receive(message: FakeMessage, eventId = `e${++this.eventCounter}`): string {
    if (!this.sink) throw new Error('fake adapter is not started')
    const kind = message.kind ?? 'dm'
    this.sink({
      platform: this.platform,
      platformEventId: eventId,
      account: { platformUserId: message.from, displayName: message.from, isBot: message.isBot ?? false },
      conversation: { platformChatId: message.chat ?? message.from, kind, ...(message.title ? { title: message.title } : {}) },
      addressedToAgent: message.addressed ?? kind === 'dm',
      platformMessageId: `m-${eventId}`,
      text: message.text,
      quoted: message.quoted ?? [],
      ...(message.command ? { command: message.command } : {}),
      ...(message.webhook ? { webhook: message.webhook } : {}),
      ...(message.files ? { files: message.files } : {}),
      raw: { fake: true, eventId },
    })
    return eventId
  }

  async send(message: OutboundMessage): Promise<{ platformMessageId: string }> {
    if (this.failNextSends > 0) {
      this.failNextSends--
      throw new Error('fake platform unavailable')
    }
    this.sent.push(message)
    return { platformMessageId: `out-${this.sent.length}` }
  }
}

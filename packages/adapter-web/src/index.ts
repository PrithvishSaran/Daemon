import type { AdapterState, GatewayAdapter, InboundEvent, OutboundMessage } from '@daemon/contract'

/**
 * The panel's chat as a platform. Only the panel token's holder can
 * reach it, so its one account is the owner's (`ownerAccounts`). A message carries a client id, the
 * dedupe key, so a retried post is stored once. Delivery is the kernel's own record: the panel
 * reads the Thread's history, so `send` only confirms.
 */
export class WebAdapter implements GatewayAdapter {
  readonly platform = 'web'
  readonly ownerAccounts = ['web:owner']
  private sink: ((event: InboundEvent) => void) | null = null

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal, _state: AdapterState): Promise<void> {
    this.sink = sink
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    this.sink = null
  }

  /** The owner typed a message, or pressed a button, in the panel. */
  post(input: { id: string, text?: string, button?: string, reaction?: string }): void {
    if (!this.sink) throw new Error('web chat is not running')
    const text = (input.text ?? '').trim()
    const command = input.reaction ? { name: 'reaction', args: input.reaction } : input.button ? { name: 'button', args: input.button } : /^\/([a-z][a-z0-9_]*)\s*(.*)$/s.exec(text)
    this.sink({
      platform: 'web',
      platformEventId: input.id,
      account: { platformUserId: 'owner', displayName: 'Owner (panel)', isBot: false },
      conversation: { platformChatId: 'owner', kind: 'dm', title: 'Panel chat' },
      addressedToAgent: true,
      platformMessageId: input.id,
      text,
      quoted: [],
      ...command === null ? {} : Array.isArray(command) ? { command: { name: command[1]!, args: (command[2] ?? '').trim() } } : { command },
      raw: { id: input.id },
    })
  }

  async send(message: OutboundMessage): Promise<{ platformMessageId: string }> {
    return { platformMessageId: message.itemId }
  }
}

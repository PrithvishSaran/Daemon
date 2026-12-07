import { readFileSync } from 'node:fs'
import type { AdapterState, GatewayAdapter, InboundEvent, OutboundMessage } from '@daemon/contract'
import { ImapClient, ImapError } from './imap.ts'
import { type ParsedMail, composeMail, parseMail } from './mime.ts'
import { SmtpError, sendMail } from './smtp.ts'

export { ImapError } from './imap.ts'
export { SmtpError } from './smtp.ts'
export { composeMail, parseMail } from './mime.ts'

export interface EmailAdapterOptions {
  /** daemon's own address: mail to it addresses daemon; replies come from it. */
  readonly address: string
  readonly imap: { readonly host: string, readonly port: number, readonly secure: boolean }
  readonly smtp: { readonly host: string, readonly port: number, readonly secure: boolean }
  readonly user: string
  readonly password: () => string
  readonly mailbox?: string
  /** Longest IDLE before re-checking; the server may also wake it. */
  readonly idleMs?: number
  readonly maxBackoffMs?: number
}

interface ThreadState {
  /** Who to answer: the last authenticated sender in the thread. */
  readonly to: string
  readonly subject: string
  readonly references: string[]
  /** The options of the last question asked in the thread: a reply naming one answers it. */
  readonly options?: ReadonlyArray<{ id: string, label: string }>
}

/**
 * Email through IMAP and SMTP. New mail is found by UID past a persisted
 * cursor (reset when the mailbox's UIDVALIDITY changes), handed to the kernel, then marked `\Seen`;
 * IDLE waits for more. A sender becomes a known account only when the receiving server's
 * `Authentication-Results` shows DKIM or SPF pass; otherwise the mail comes from the separate,
 * never-paired account `unverified:<address>`, so a forged From cannot speak as anyone. A thread
 * is the root of its `References`. Email has no buttons: a question lists its options as words, and
 * a reply whose first line is one of them answers it.
 */
export class EmailAdapter implements GatewayAdapter {
  readonly platform = 'email'
  private readonly options: EmailAdapterOptions
  private state: AdapterState | null = null

  constructor(options: EmailAdapterOptions) {
    this.options = options
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal, state: AdapterState): Promise<void> {
    this.state = state
    let backoff = 1000
    const max = this.options.maxBackoffMs ?? 60_000
    while (!signal.aborted) {
      let client: ImapClient | null = null
      try {
        client = await ImapClient.connect(this.options.imap)
        await client.login(this.options.user, this.options.password())
        const { uidValidity } = await client.select(this.options.mailbox ?? 'INBOX')
        if (state.get('uidvalidity') !== uidValidity) {
          state.set('uidvalidity', uidValidity)
          state.set('uid', '0')
        }
        backoff = 1000
        while (!signal.aborted) {
          for (const uid of await client.uidsAfter(Number(state.get('uid') ?? 0))) {
            const raw = await client.fetch(uid)
            if (raw !== null) {
              const event = this.toEvent(parseMail(raw), uid)
              if (event) sink(event)
            }
            state.set('uid', String(uid))
            await client.markSeen(uid)
          }
          await client.idle(this.options.idleMs ?? 25 * 60_000, signal)
        }
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ImapError && error.isAuthFailure) throw error
      } finally {
        client?.close()
      }
      await sleep(backoff, signal)
      backoff = Math.min(backoff * 2, max)
    }
  }

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ platformMessageId: string }> {
    const thread = this.thread(message.platformChatId)
    if (!thread) throw new Error(`no address known for thread ${message.platformChatId}`)
    const words = message.buttons.length > 0 ? `\n\nReply with one of: ${message.buttons.map(b => b.label).join(' / ')}` : ''
    const replyTo = message.replyToPlatformMessageId ?? thread.references.at(-1) ?? null
    const { messageId, raw } = composeMail({
      from: this.options.address, to: thread.to, subject: /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`,
      inReplyTo: replyTo, references: thread.references, text: `${message.text}${words}`,
      attachments: message.attachments.map(a => ({ name: a.name, bytes: readFileSync(a.path) })), domain: this.options.address.split('@')[1] ?? 'daemon.local',
    })
    try {
      await sendMail({ ...this.options.smtp, user: this.options.user, password: this.options.password }, { from: this.options.address, to: [thread.to] }, raw, signal)
    } catch (error) {
      if (error instanceof SmtpError) throw new Error(error.message)
      throw error
    }
    this.setThread(message.platformChatId, {
      ...thread, references: [...thread.references, messageId].slice(-20),
      ...message.buttons.length > 0 ? { options: message.buttons.map(b => ({ id: b.id, label: b.label })) } : {},
    })
    return { platformMessageId: messageId }
  }

  private toEvent(mail: ParsedMail, uid: number): InboundEvent | null {
    if (!mail.from || mail.from === this.options.address.toLowerCase()) return null
    const root = mail.references[0] ?? mail.inReplyTo ?? mail.messageId
    const sender = mail.authenticated ? mail.from : `unverified:${mail.from}`
    const previous = this.thread(root)
    // Replies go only to a sender whose address was authenticated.
    if (mail.authenticated) {
      this.setThread(root, { to: mail.from, subject: mail.subject, references: [...mail.references, mail.messageId].slice(-20), ...previous?.options ? { options: previous.options } : {} })
    }
    const firstLine = mail.own.split('\n')[0]?.trim().toLowerCase() ?? ''
    const answer = previous?.options?.find(o => o.label.toLowerCase() === firstLine || o.id === firstLine)
    const command = answer ? { name: 'button', args: answer.id } : /^\/([a-z][a-z0-9_]*)\s*(.*)$/s.exec(mail.own)
    return {
      platform: 'email',
      platformEventId: mail.messageId,
      account: { platformUserId: sender, displayName: mail.from, isBot: false },
      conversation: { platformChatId: root, kind: 'email-thread', ...mail.subject ? { title: mail.subject.slice(0, 200) } : {} },
      addressedToAgent: mail.to.includes(this.options.address.toLowerCase()),
      platformMessageId: mail.messageId,
      ...mail.inReplyTo ? { replyToPlatformMessageId: mail.inReplyTo } : {},
      text: mail.own,
      quoted: mail.quoted ? [{ text: mail.quoted }] : [],
      ...command === null ? {} : Array.isArray(command) ? { command: { name: command[1]!, args: (command[2] ?? '').trim() } } : { command },
      raw: { uid, messageId: mail.messageId, from: mail.from, authenticated: mail.authenticated },
    }
  }

  private thread(root: string): ThreadState | null {
    const value = this.state?.get(`thread:${root}`)
    return value ? JSON.parse(value) as ThreadState : null
  }

  private setThread(root: string, value: ThreadState): void {
    this.state?.set(`thread:${root}`, JSON.stringify(value))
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

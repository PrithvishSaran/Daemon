import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GatewayAdapter, InboundEvent, OutboundMessage } from '@daemon/contract'
import { z } from 'zod'

/**
 * A local chat platform: `<dir>/inbox/*.json` are messages to daemon, `<dir>/outbox/*.json` are
 * its replies. For trying daemon without any bot account, and for live end-to-end checks.
 *
 * Inbox file: `{ "from": "owner", "text": "hello" }` (optional `chat`, `quoted`, `command`). A
 * group message sets `"kind": "group"` with a `chat` (and optional `title`); it addresses daemon only
 * with `"addressed": true`. Each file is one message; once stored by the kernel it moves to `inbox/done/`.
 */

const InboxFileSchema = z.object({
  from: z.string().min(1).max(100),
  text: z.string().max(64 * 1024).default(''),
  chat: z.string().min(1).max(100).optional(),
  quoted: z.array(z.object({ text: z.string(), author: z.string().optional() }).strict()).default([]),
  command: z.object({ name: z.string(), args: z.string().default('') }).strict().optional(),
  kind: z.enum(['dm', 'group']).default('dm'),
  title: z.string().min(1).max(200).optional(),
  addressed: z.boolean().optional(),
}).strict()

export class LocalAdapter implements GatewayAdapter {
  readonly platform = 'local'
  private readonly inbox: string
  private readonly done: string
  private readonly rejected: string
  private readonly outbox: string
  private readonly pollMs: number

  constructor(options: { dir: string, pollMs?: number }) {
    this.inbox = join(options.dir, 'inbox')
    this.done = join(this.inbox, 'done')
    this.rejected = join(this.inbox, 'rejected')
    this.outbox = join(options.dir, 'outbox')
    this.pollMs = options.pollMs ?? 500
    for (const dir of [this.inbox, this.done, this.rejected, this.outbox]) mkdirSync(dir, { recursive: true })
  }

  async start(sink: (event: InboundEvent) => void, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      for (const file of readdirSync(this.inbox).filter(f => f.endsWith('.json')).sort()) {
        const path = join(this.inbox, file)
        let parsed: z.output<typeof InboxFileSchema>
        try {
          parsed = InboxFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
        } catch {
          renameSync(path, join(this.rejected, file))
          continue
        }
        sink({
          platform: 'local',
          platformEventId: file,
          account: { platformUserId: parsed.from, displayName: parsed.from, isBot: false },
          conversation: { platformChatId: parsed.chat ?? parsed.from, kind: parsed.kind, ...(parsed.title ? { title: parsed.title } : {}) },
          addressedToAgent: parsed.addressed ?? parsed.kind === 'dm',
          platformMessageId: file,
          text: parsed.text,
          quoted: parsed.quoted,
          ...(parsed.command ? { command: parsed.command } : {}),
          raw: parsed,
        })
        renameSync(path, join(this.done, file))
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.pollMs)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      })
    }
  }

  async send(message: OutboundMessage): Promise<{ platformMessageId: string }> {
    const id = `${new Date().toISOString().replaceAll(':', '-')}-${message.itemId}`
    // Files land next to the message, named `<message id>-<file name>`.
    const attachments = message.attachments.map((a) => {
      const name = `${id}-${a.name}`
      copyFileSync(a.path, join(this.outbox, name))
      return name
    })
    writeFileSync(join(this.outbox, `${id}.json`), JSON.stringify({
      chat: message.platformChatId,
      text: message.text,
      buttons: message.buttons,
      replyTo: message.replyToPlatformMessageId,
      ...(attachments.length > 0 ? { attachments } : {}),
    }, null, 2))
    return { platformMessageId: id }
  }
}

import type { DaemonPaths, HostTrigger } from '@daemon/contract'
import { type KernelClient, readCurrentPolicy, withReadOnly } from '@daemon/core'

/**
 * The chat commands the host runs: `/new`, `/status`, `/stop`. The kernel runs the
 * ones that change kernel state (`/pair`, `/pause all`, `/resume`, `/quiet`, `/sethome`,
 * `/platform`) and those never reach the host.
 */

const HOST_COMMANDS = new Set(['new', 'status', 'stop'])

export class HostCommands {
  private readonly kernel: KernelClient
  private readonly paths: DaemonPaths

  constructor(kernel: KernelClient, paths: DaemonPaths) {
    this.kernel = kernel
    this.paths = paths
  }

  /** Runs the command if it is one of the host's; returns whether it did. */
  async handle(trigger: HostTrigger): Promise<boolean> {
    const name = trigger.command?.name
    if (!name || !HOST_COMMANDS.has(name)) return false
    if (name === 'new') await this.kernel.call('desk.rotate', { triggerId: trigger.triggerId })
    await this.kernel.call('gateway.enqueue', {
      threadId: trigger.threadId, purpose: 'answer', text: this.reply(name),
      replyToEnvelopeId: trigger.envelopeId, idempotencyKey: `answer:${trigger.triggerId}`,
    }).catch((error: { code?: string }) => {
      if (error.code !== 'duplicate') throw error
    })
    return true
  }

  private reply(name: string): string {
    switch (name) {
      case 'new': return 'Starting fresh. What can I do for you?'
      case 'stop': return 'Nothing is running on this chat.'
      default: return this.status()
    }
  }

  /** One message: running work, waiting questions, budget left today. */
  private status(): string {
    return withReadOnly(this.paths.dbPath, (db) => {
      const { policy } = readCurrentPolicy(db)
      const paused = db.prepare("SELECT value FROM kernel_state WHERE key = 'paused'").get()?.value === 'true'
      const waiting = Number((db.prepare("SELECT COUNT(*) AS n FROM questions WHERE state = 'open' AND expires_at > ?").get(new Date().toISOString()) as { n: number }).n)
      const queued = Number((db.prepare("SELECT COUNT(*) AS n FROM outbox_items WHERE state IN ('queued', 'held', 'sending')").get() as { n: number }).n)
      const cap = policy.caps.dailyGlobalPct
      const legs = Number((db.prepare('SELECT COUNT(*) AS n FROM legs WHERE ended_at IS NULL').get() as { n: number }).n)
      const now = new Date()
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
      const spent = Number((db.prepare('SELECT COALESCE(SUM(weekly_pct), 0) AS pct FROM spend WHERE day = ?').get(today) as { pct: number }).pct)
      return [
        paused ? 'Paused (send /resume to continue).' : 'Running.',
        `Tickets: ${legs === 0 ? 'none running' : `${legs} running`}.`,
        `Waiting for an answer: ${waiting === 0 ? 'nothing' : `${waiting} question${waiting === 1 ? '' : 's'}`}.`,
        `Messages waiting to go out: ${queued}.`,
        `Budget today: ${spent.toFixed(2)} weekly-% spent; ${cap === null ? 'no cap set' : `cap ${cap}`}.`,
      ].join('\n')
    })
  }
}

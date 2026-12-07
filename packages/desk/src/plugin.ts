import { resolvePaths } from '@daemon/contract'
import { KernelClient, TriggerFeed, readCurrentPolicy, withReadOnly } from '@daemon/core'
import { HostCommands, approvalAnswerer, questionAnswerer } from '@daemon/gateway'
import { Deriver, appCaptureListener } from '@daemon/memory'
import type { Context } from '@deepseek-ai/cordis'
import { Desk } from './desk.ts'
import { DESK_INJECTS, type DshSeams, type HostEvents } from './dsh-seams.ts'
import { memoryRunner } from './memory-runner.ts'
import { deskUsageListener } from './usage.ts'

/**
 * The Desk plugin in the dsh host: connects to the kernel, claims explicit Triggers, runs the host's
 * chat commands and hands every other message to its burst session. It also answers dsh approvals
 * and questions from Desk sessions in chat. If the kernel is not up yet, it keeps retrying; nothing
 * is lost, because Triggers wait in the kernel until claimed.
 */

export const name = 'daemon-desk'
export const inject = [...DESK_INJECTS]

const RECONNECT_MS = 2000

export function apply(ctx: Context): void {
  const paths = resolvePaths()
  const dsh = ctx as unknown as DshSeams
  let stopped = false
  let feed: TriggerFeed | undefined
  let client: KernelClient | undefined
  let deriver: Deriver | undefined
  let nightly: NodeJS.Timeout | undefined
  const listeners: Array<() => void> = []

  const connect = async (): Promise<void> => {
    while (!stopped) {
      try {
        client = await KernelClient.connectTo(paths)
        const level1 = () => withReadOnly(paths.dbPath, readCurrentPolicy).policy.memory.level1
        const runner = memoryRunner(dsh, paths)
        deriver = new Deriver({
          kernel: client, runner, policy: level1, log: message => ctx.logger.info('%s', message),
          dreamedSince: (personId, at) => withReadOnly(paths.dbPath, db => db.prepare("SELECT 1 FROM memory_runs WHERE person_id = ? AND kind = 'dream' AND at >= ?").get(personId, at.toISOString()) !== undefined),
        })
        const desk = new Desk(dsh, client, paths, { deriver, runner, policy: level1 })
        const memory = deriver
        nightly = setInterval(() => {
          const owner = withReadOnly(paths.dbPath, db => db.prepare("SELECT person_id FROM persons WHERE class = 'owner'").get()?.person_id)
          if (owner !== undefined) memory.tick(new Date(), String(owner))
        }, 60_000)
        const commands = new HostCommands(client, paths)
        const kernel = client
        const answerers = withReadOnly(paths.dbPath, readCurrentPolicy).policy.gateway.answerers
        const timeouts = {
          approvalTimeoutSeconds: () => answerers.approvalTimeoutSeconds,
          questionTimeoutSeconds: () => answerers.questionTimeoutSeconds,
        }
        const events = ctx as unknown as HostEvents
        listeners.push(
          events.on('approval/request', approvalAnswerer(client, id => desk.currentFor(id), timeouts)),
          events.on('user-questions/request', questionAnswerer(client, id => desk.currentFor(id), timeouts)),
          events.on('session/event', deskUsageListener(client)),
          events.on('session/event', session => memory.activity(session.id)),
          // The owner's app chat feeds memory too; once it goes quiet the deriver reads it under a host session.
          events.on('session/event', appCaptureListener(client, (sessionId, personId) => memory.watch(sessionId, personId, () => null, () => true))),
        )
        feed = new TriggerFeed(client, async (trigger) => {
          // `/new` ends a conversation: the deriver reads what is pending before the Desk rotates.
          if (trigger.command?.name === 'new' && trigger.senderClass === 'owner' && trigger.personId) {
            void memory.newSession(trigger.personId).catch(error => ctx.logger.warn('memory deriver: %s', String(error)))
          }
          if (!await commands.handle(trigger)) await desk.handle(trigger)
        }, {
          pollMs: 500,
          onError: (error, trigger) => {
            const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
            ctx.logger.warn('daemon desk: %s', message)
            if (trigger) {
              void kernel.call('ledger.append', {
                kind: 'desk.failed', actor: 'desk', subject: trigger.triggerId, data: { error: message.slice(0, 4000) },
              }).catch(() => {})
            }
          },
        })
        feed.start()
        ctx.logger.info('daemon desk connected to the kernel')
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, RECONNECT_MS))
      }
    }
  }

  void connect()
  ctx.effect(() => () => {
    stopped = true
    feed?.stop()
    clearInterval(nightly)
    void deriver?.stop()
    for (const dispose of listeners.splice(0)) dispose()
    client?.close()
  })
}

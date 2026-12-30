import { join } from 'node:path'
import { ModelBroker } from '@daemon/broker'
import { codexGrant } from '@daemon/broker/grant'
import { handsPaths, resolvePaths } from '@daemon/contract'
import { KernelClient, readCurrentPolicy, withReadOnly } from '@daemon/core'
import { memoryRunner } from '@daemon/desk/memory-runner'
import type { DshSeams } from '@daemon/desk/dsh-seams'
import type { Context } from '@deepseek-ai/cordis'
import { handsRoute } from '@daemon/relay/acp'
import { SkillLoads } from './origin.ts'
import { CaptureRunner } from './capture.ts'
import { ConsolidateRunner } from './consolidate.ts'
import { EvolveRunner } from './evolve.ts'

/**
 * The learner in the dsh host: Capture every minute while learning is on (Policy
 * `learner.enabled`), Consolidate when the kernel opens the night's run (replays through this
 * plugin's own model broker, as role `learner`), and the skills the host's own sessions load.
 * Evolve's search rounds follow the night's Consolidate while Evolve is on and its
 * data gate is open. Nothing runs while learning is off.
 */

export const name = 'daemon-learner'
export const inject = ['agents', 'agentPresets', 'workspaceRegistry', 'permissionPresets', 'sessionController', 'subagents', 'credentials'] as const

const TICK_MS = 60_000
const RECONNECT_MS = 2000

interface SessionEvents {
  on(event: 'session/event', listener: (session: { readonly id: string }, event: { readonly type: string, readonly data: unknown }) => void): () => void
}

export function apply(ctx: Context): void {
  const paths = resolvePaths()
  const dsh = ctx as unknown as DshSeams
  let stopped = false
  let client: KernelClient | undefined
  let capture: CaptureRunner | undefined
  let evolve: EvolveRunner | undefined
  let broker: ModelBroker | undefined
  let timer: NodeJS.Timeout | undefined
  let dispose: (() => void) | undefined

  const connect = async (): Promise<void> => {
    while (!stopped) {
      try {
        client = await KernelClient.connectTo(paths)
        const kernel = client
        const learner = () => withReadOnly(paths.dbPath, readCurrentPolicy).policy.learner
        capture = new CaptureRunner({ kernel, runner: memoryRunner(dsh, paths), hands: handsPaths(paths.handsRoot), sessionsDir: join(paths.dshHome, 'sessions'), policy: learner })
        const runner = capture
        broker = new ModelBroker({ kernel, grant: codexGrant(ctx) })
        await broker.start()
        const replay = { kernel, hands: handsPaths(paths.handsRoot), broker, endpoints: await kernel.call('hands.endpoints', {}) }
        kernel.onReconnect(async () => { Object.assign(replay.endpoints, await kernel.call('hands.endpoints', {})) })
        const workerModel = () => handsRoute(withReadOnly(paths.dbPath, readCurrentPolicy).policy, 'worker').model
        const nights = new ConsolidateRunner({ replay, learnDir: join(paths.osHome, 'learn'), policy: learner, model: workerModel })
        evolve = new EvolveRunner({
          replay, runner: memoryRunner(dsh, paths), learner, model: workerModel,
          evolve: () => withReadOnly(paths.dbPath, readCurrentPolicy).policy.evolve,
        })
        const search = evolve
        const failed = (error: unknown) => kernel.call('ledger.append', { kind: 'learn.host-failed', actor: 'learner', data: { error: String(error).slice(0, 2000) } }).catch(() => {})
        timer = setInterval(() => {
          void runner.tick().catch(failed)
          // Evolve's round opens only after the night's Consolidate is done, so the two never overlap.
          void nights.tick().then(() => search.tick()).catch(failed)
        }, TICK_MS)
        const trackers = new WeakMap<object, SkillLoads>()
        dispose = (ctx as unknown as SessionEvents).on('session/event', (session, event) => {
          if (event.type !== 'tool/call' && event.type !== 'tool/result') return
          let tracker = trackers.get(session)
          if (!tracker) {
            if (event.type !== 'tool/call' || (event.data as { name?: string }).name !== 'skill') return
            tracker = new SkillLoads()
            trackers.set(session, tracker)
          }
          const skill = tracker.observe(event)
          if (skill) void kernel.call('learner.skillLoads', { sessionId: session.id, skills: [skill] }).catch(failed)
        })
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, RECONNECT_MS))
      }
    }
  }

  void connect()
  ctx.effect(() => () => {
    stopped = true
    clearInterval(timer)
    capture?.stop()
    evolve?.stop()
    void broker?.stop()
    dispose?.()
    client?.close()
  })
}

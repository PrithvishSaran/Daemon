import { resolvePaths } from '@daemon/contract'
import { KernelClient } from '@daemon/core'
import type { Context } from '@deepseek-ai/cordis'
import type { DshSeams } from '@daemon/desk/dsh-seams'
import { Router } from './router.ts'

/**
 * The Router plugin in the dsh host: connects to the kernel and, every few seconds, hands claimed
 * candidate cards to the Router session. Nothing is lost while the host or kernel is down: Evals
 * wait in the kernel until claimed, and a claim nobody answered is offered again.
 */

export const name = 'daemon-router'
export const inject = ['agents', 'agentPresets', 'workspaceRegistry', 'permissionPresets', 'sessionController'] as const

const POLL_MS = 3000
const RECONNECT_MS = 2000

export function apply(ctx: Context): void {
  const paths = resolvePaths()
  const dsh = ctx as unknown as DshSeams
  let stopped = false
  let client: KernelClient | undefined
  let timer: NodeJS.Timeout | undefined

  const loop = async (router: Router): Promise<void> => {
    if (stopped) return
    try {
      await router.tick()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/kernel connection closed/.test(message)) {
        client?.close()
        void connect()
        return
      }
      void client?.call('ledger.append', { kind: 'router.host-failed', actor: 'router', data: { error: message.slice(0, 2000) } }).catch(() => {})
    }
    if (!stopped) timer = setTimeout(() => void loop(router), POLL_MS)
  }

  const connect = async (): Promise<void> => {
    while (!stopped) {
      try {
        client = await KernelClient.connectTo(paths)
        void loop(new Router(dsh, client, paths))
        ctx.logger.info('daemon router connected to the kernel')
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, RECONNECT_MS))
      }
    }
  }

  void connect()
  ctx.effect(() => () => {
    stopped = true
    clearTimeout(timer)
    client?.close()
  })
}

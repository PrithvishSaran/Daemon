import { readEndpoint } from '@daemon/browser/endpoint'
import { ModelBroker } from '@daemon/broker'
import { codexGrant } from '@daemon/broker/grant'
import { handsPaths, loadInstall, resolvePaths } from '@daemon/contract'
import { KernelClient, readCurrentPolicy, withReadOnly } from '@daemon/core'
import type { Context } from '@deepseek-ai/cordis'
import { Relay } from './relay.ts'

/**
 * The relay plugin in the dsh host: one model broker (holding the only route to the real Codex
 * grant) and the relay that runs queued `quick`/`task` Tickets in the hands world. It retries the
 * kernel connection; nothing is lost meanwhile, because Tickets wait in the kernel.
 */

export const name = 'daemon-relay'
export const inject = ['credentials']

const RECONNECT_MS = 2000

export function apply(ctx: Context): void {
  const paths = resolvePaths()
  let stopped = false
  let client: KernelClient | undefined
  let broker: ModelBroker | undefined
  let relay: Relay | undefined

  const connect = async (): Promise<void> => {
    while (!stopped) {
      try {
        client = await KernelClient.connectTo(paths)
        broker = new ModelBroker({ kernel: client, grant: codexGrant(ctx), browser: () => readEndpoint(paths.osHome) })
        const install = loadInstall(paths.installYaml)
        await broker.start(install.role === 'brain' ? install.brain.ports?.broker ?? 0 : 0)
        const { maxLegs, reservedSlots } = withReadOnly(paths.dbPath, readCurrentPolicy).policy.tickets
        relay = new Relay({ kernel: client, hands: handsPaths(paths.handsRoot), broker, dbPath: paths.dbPath, maxLegs, reservedSlots, endpoints: await client.call('hands.endpoints', {}), sitesPipe: { pipeName: paths.sitesPipeName, keyFile: paths.rpcKeyFile } })
        const running = relay
        client.onReconnect(() => running.kernelRestarted())
        await relay.start()
        ctx.logger.info('daemon relay connected (max %d legs)', maxLegs)
        return
      } catch (error) {
        ctx.logger.warn('daemon relay: %s', error instanceof Error ? error.message : String(error))
        await broker?.stop()
        client?.close()
        await new Promise(resolve => setTimeout(resolve, RECONNECT_MS))
      }
    }
  }

  void connect()
  ctx.effect(() => () => {
    stopped = true
    void relay?.stop().finally(() => {
      void broker?.stop()
      client?.close()
    })
  })
}

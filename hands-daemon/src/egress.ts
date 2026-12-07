import { Resolver } from 'node:dns/promises'
import net from 'node:net'
import type { EgressTripwire } from '@daemon/contract'

/**
 * The egress tripwire, a fixed template run as the worker principal: a direct
 * connection out and a name lookup must both fail, and the kernel's proxy port must answer. The hands
 * world reports on itself here, so this only raises an alarm; the firewall one-shot is the authority.
 */

const DIRECT = { host: '1.1.1.1', port: 443 }
const LOOKUP = 'example.com'
const SECONDS = 3

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(SECONDS * 1000, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function resolves(name: string): Promise<boolean> {
  const resolver = new Resolver({ timeout: SECONDS * 1000, tries: 1 })
  try {
    return (await resolver.resolve4(name)).length > 0
  } catch {
    return false
  }
}

export async function egressTripwire(proxyPort: number): Promise<EgressTripwire> {
  const [direct, dns, proxy] = await Promise.all([connects(DIRECT.host, DIRECT.port), resolves(LOOKUP), connects('127.0.0.1', proxyPort)])
  return { direct: direct ? 'open' : 'blocked', dns: dns ? 'open' : 'blocked', proxy: proxy ? 'up' : 'down' }
}

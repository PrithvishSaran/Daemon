import { join } from 'node:path'
import type { MethodResult } from '@daemon/contract'
import type { HandsTarget, KernelClient } from '@daemon/core'
import type { AcpDeps } from './acp.ts'

/**
 * Where a Ticket's legs run: which hands daemon (this machine's pipe, or a remote
 * site's through the kernel's `sites` pipe), and the three endpoints its child dials. On a site
 * those are the site link's loopback forwarders, and the library is under the site's hands root;
 * the brain passes the site's paths back as strings and never builds one with its own `path`.
 */
export interface Place {
  readonly site: string
  readonly remote: boolean
  readonly platform: string
  readonly target: HandsTarget
  readonly brokerUrl: (ticketId: string) => string
  readonly batonUrl: string
  readonly proxyUrl: string
  readonly library: string
}

/** The kernel's `sites` pipe, for reaching a remote site's hands. */
export interface SitesPipe {
  readonly pipeName: string
  readonly keyFile: string
}

/** A Ticket's machine is not linked: its leg ends `interrupted` and it waits. */
export class SiteOffline extends Error {
  override readonly name = 'SiteOffline'
}

export function localPlace(deps: AcpDeps, site = 'machine'): Place {
  return {
    site, remote: false, platform: process.platform, target: deps.hands,
    brokerUrl: ticketId => deps.broker.urlFor(ticketId), batonUrl: deps.endpoints.batonUrl, proxyUrl: deps.endpoints.proxyUrl,
    library: join(deps.hands.root, 'library'),
  }
}

type Where = MethodResult<'sites.execFor'>

export function placeFrom(deps: AcpDeps & { readonly sitesPipe?: SitesPipe }, where: Where): Place {
  if (where.local) return localPlace(deps, where.site)
  if (!where.linked || where.remote === null || deps.sitesPipe === undefined) throw new SiteOffline(`${where.site} is not linked`)
  const { forwarders, handsRoot } = where.remote
  const sep = where.platform === 'win32' ? '\\' : '/'
  return {
    site: where.site, remote: true, platform: where.platform,
    target: { pipeName: deps.sitesPipe.pipeName, keyFile: deps.sitesPipe.keyFile, site: where.site },
    brokerUrl: ticketId => rebase(deps.broker.urlFor(ticketId), forwarders.broker),
    batonUrl: rebase(deps.endpoints.batonUrl, forwarders.baton),
    proxyUrl: rebase(deps.endpoints.proxyUrl, forwarders.proxy),
    library: `${handsRoot.replace(/[\\/]+$/, '')}${sep}library`,
  }
}

export async function placeOf(deps: AcpDeps & { readonly kernel: KernelClient, readonly sitesPipe?: SitesPipe }, ticketId: string): Promise<Place> {
  return placeFrom(deps, await deps.kernel.call('sites.execFor', { ticketId }))
}

/** The egress proxy's URL carrying a bearer as its proxy credentials. */
export function proxyWith(proxyUrl: string, user: string, bearer: string): string {
  const proxy = new URL(proxyUrl)
  proxy.username = user
  proxy.password = bearer
  return proxy.href
}

/** The same path and query on another loopback origin: a forwarder carries bytes, so the brain's endpoint sees the request it expects. */
export function rebase(url: string, origin: string): string {
  const u = new URL(url)
  return `${origin}${u.pathname}${u.search}`
}

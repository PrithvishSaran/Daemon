import { BlockList, isIP } from 'node:net'

/**
 * Where a browser session may connect. The filter proxy applies this to every connection Chromium
 * makes, including redirects and WebSockets, so a page cannot talk its way around it.
 */

export type Reach =
  /** The owner's agents: the public internet and this machine's dev servers. */
  | { readonly kind: 'open' }
  /** A background worker: this machine's dev servers and the named public hosts. */
  | { readonly kind: 'limited', readonly hosts: readonly string[] }

export type IpClass = 'loopback' | 'private' | 'public'

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

/** LAN, link-local (the cloud metadata address lives here), carrier NAT, multicast and reserved ranges. */
const privateRanges = new BlockList()
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) {
  privateRanges.addSubnet(net, bits, 'ipv4')
}
for (const [net, bits] of [['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['::', 128]] as const) {
  privateRanges.addSubnet(net, bits, 'ipv6')
}

export function ipClass(ip: string): IpClass {
  const family = isIP(ip) === 6 ? 'ipv6' : 'ipv4'
  if (loopback.check(ip, family)) return 'loopback'
  return privateRanges.check(ip, family) ? 'private' : 'public'
}

/** `*` matches every host, `*.example.com` its subdomains and itself, anything else exactly. */
export function hostMatches(patterns: readonly string[], host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '')
  return patterns.some((raw) => {
    const pattern = raw.toLowerCase()
    if (pattern === '*') return true
    if (pattern.startsWith('*.')) return name === pattern.slice(2) || name.endsWith(pattern.slice(1))
    return name === pattern
  })
}

export type Decision = { readonly ok: true } | { readonly ok: false, readonly reason: string }

/** Whether a connection to `host` (resolved to `ip`) on `port` is allowed. */
export function decide(reach: Reach, target: { host: string, ip: string, port: number }, blockedPorts: readonly number[]): Decision {
  const kind = ipClass(target.ip)
  if (kind === 'loopback') {
    return blockedPorts.includes(target.port)
      ? { ok: false, reason: `port ${target.port} on this machine is one of daemon's own services` }
      : { ok: true }
  }
  if (kind === 'private') return { ok: false, reason: `${target.host} is a private network address` }
  if (reach.kind === 'open' || hostMatches(reach.hosts, target.host)) return { ok: true }
  return { ok: false, reason: `${target.host} is not on the list of sites background work may open` }
}

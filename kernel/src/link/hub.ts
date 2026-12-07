import http from 'node:http'
import net from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import type { LinkPolicy } from '@daemon/contract'
import { AuthSchema, ByeSchema, type ByeReason, type Hello, HelloSchema, LINK_VERSION, Mux, type RefusalCode, SITE_TARGETS, challengeText, fingerprint, isSitePublicKey, splice, verifyWith } from '@daemon/link'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Deployment } from '../brain/deployment.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'
import type { SiteRow, Sites } from '../sites/sites.ts'
import type { Pairings } from './pairing.ts'

/**
 * The link hub: a loopback listener in the kernel, behind Caddy on its own host name and
 * outside the web gate. Sites dial in; each proves its key on a fresh nonce, says hello, and then
 * carries numbered streams. The brain opens only `hands` on a site; a site opens only `broker`,
 * `baton` and `proxy` here, each of which still demands a per-leg bearer. The hub keeps who is
 * linked in memory and every link period in `site_links`; the stage derivation reads it.
 */

export interface HubDeps {
  readonly db: DatabaseSync
  readonly ledger: Ledger
  readonly sites: Sites
  readonly pairings: Pairings
  readonly policy: () => LinkPolicy
  readonly now: () => Date
  readonly deployment: () => Deployment
  /** A site presented a higher epoch: a newer brain exists, so this one seals itself. */
  readonly newerBrain: (epoch: number, site: string) => void
  /** The owner hears it in chat: a join, a duplicate key. */
  readonly tell: (text: string, key: string, threadId: string | null) => void
  /** Where a site's stream to a target goes on this machine; null when that endpoint is not up. */
  readonly target: (name: typeof SITE_TARGETS[number]) => { host: string, port: number } | null
  /** A link came up or went down. */
  readonly changed?: (siteId: string, linked: boolean) => void
}

/** Why a site is not linked, for the ack sentence and `/sites`. */
export interface Offline {
  readonly since: string
  readonly reason: ByeReason | 'gone' | 'refused' | 'never'
}

interface Live {
  readonly siteId: string
  readonly keyId: string
  readonly ws: WebSocket
  readonly mux: Mux
  readonly linkId: string
  readonly hello: Hello
  lastSeen: number
  bye: ByeReason | null
}

const HANDSHAKE_MS = 10_000
/** How long a linked twin has to answer a ping before a second connection with its key replaces it. */
const TWIN_PROBE_MS = 3_000
const MAX_FRAME = 2 * 1024 * 1024
const ENROL_BODY = 4096

export class LinkHub {
  private readonly deps: HubDeps
  private readonly live = new Map<string, Live>()
  private readonly offline = new Map<string, Offline>()
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME })
  private server: http.Server | null = null
  private heartbeat: NodeJS.Timeout | undefined

  constructor(deps: HubDeps) {
    this.deps = deps
  }

  async listen(address: string): Promise<{ port: number }> {
    // Periods a crashed kernel never closed ended with it.
    this.deps.db.prepare("UPDATE site_links SET closed_at = ?, reason = 'the brain restarted' WHERE closed_at IS NULL").run(this.deps.now().toISOString())
    const [host, port] = address.split(':')
    // Anyone on the internet reaches this: a caller that hangs up mid-body, or any failure, must never end the kernel.
    const server = http.createServer((req, res) => void this.http(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }))
    server.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '/', 'http://link').pathname !== '/link/connect') return void socket.destroy()
      this.wss.handleUpgrade(req, socket, head, ws => this.connection(ws))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(Number(port), host, () => resolve())
    })
    this.server = server
    const { heartbeatSeconds } = this.deps.policy()
    this.heartbeat = setInterval(() => this.beat(), heartbeatSeconds * 1000)
    this.heartbeat.unref()
    return { port: (server.address() as net.AddressInfo).port }
  }

  /** True while the machine site has a live, said-hello link. */
  linked(siteId: string): boolean {
    return this.live.has(siteId)
  }

  /** Since when and why a machine is not linked; null while it is. */
  offlineOf(siteId: string): Offline | null {
    if (this.live.has(siteId)) return null
    return this.offline.get(siteId) ?? this.lastPeriod(siteId)
  }

  /** The hello of a linked machine (forwarders, hands root, offered folders, audit). */
  helloOf(siteId: string): Hello | null {
    return this.live.get(siteId)?.hello ?? null
  }

  /** A new `hands` stream to a linked site, or null. */
  openHands(siteId: string): Duplex | null {
    const link = this.live.get(siteId)
    return link === undefined ? null : link.mux.open('hands')
  }

  /** A new `chrome` stream to a linked site: its owner's Chrome DevTools, if they share it. */
  openChrome(siteId: string): Duplex | null {
    const link = this.live.get(siteId)
    return link === undefined ? null : link.mux.open('chrome')
  }

  /** `/site revoke <name>`: the key is refused from now on and the link closes. */
  revoke(site: SiteRow, reason: string): number {
    const revoked = this.deps.db.prepare('UPDATE site_keys SET revoked_at = ?, reason = ? WHERE site_id = ? AND revoked_at IS NULL').run(this.deps.now().toISOString(), reason, site.siteId).changes
    this.drop(site.siteId, 'refused', reason)
    this.deps.ledger.append({ kind: 'site.revoked', actor: 'owner', subject: site.siteId, data: { name: site.name, keys: Number(revoked), reason } })
    return Number(revoked)
  }

  async stop(): Promise<void> {
    clearInterval(this.heartbeat)
    for (const siteId of [...this.live.keys()]) this.drop(siteId, 'gone', 'the brain stopped')
    this.wss.close()
    await new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()))
    this.server?.closeAllConnections()
  }

  private async http(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://link').pathname
    if (req.method !== 'POST' || path !== '/link/enrol') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const chunk of req) {
      body += String(chunk)
      if (body.length > ENROL_BODY) {
        res.writeHead(413).end()
        return
      }
    }
    let input: Record<string, unknown>
    try {
      input = JSON.parse(body) as Record<string, unknown>
    } catch {
      res.writeHead(400).end()
      return
    }
    // Caddy forwards the caller's address; on loopback without it, the socket's.
    const source = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').split(',')[0]!.trim()
    const result = this.deps.pairings.enrol({ code: String(input.code ?? ''), publicKey: String(input.publicKey ?? ''), installId: String(input.installId ?? ''), platform: String(input.platform ?? ''), name: String(input.name ?? '') }, source)
    if (!result.ok) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, reason: result.reason }))
      return
    }
    const deployment = this.deps.deployment()
    this.deps.tell(`Site ${result.site} joined (key ${result.fingerprint}). Not you? /site revoke ${result.site}`, `site-joined:${result.siteId}:${result.fingerprint}`, result.threadId)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, site: result.site, fingerprint: result.fingerprint, deployment: deployment.deploymentId, epoch: deployment.epoch }))
  }

  private connection(ws: WebSocket): void {
    const nonce = uuidv7() + Math.random().toString(16).slice(2)
    let stage: 'auth' | 'hello' | 'live' = 'auth'
    let site: SiteRow | null = null
    let keyId = ''
    let live: Live | null = null
    const refuse = (code: RefusalCode, message: string) => {
      mux.control({ type: 'refused', code, message })
      ws.close(4000, code)
    }
    const mux: Mux = new Mux({ send: f => ws.send(f) }, 'brain', (target, stream) => {
      // Before the hello nothing is accepted; after it, only the three targets.
      const to = live === null || !(SITE_TARGETS as readonly string[]).includes(target) ? null : this.deps.target(target as typeof SITE_TARGETS[number])
      if (to === null) return void stream.destroy()
      const socket = net.connect(to.port, to.host)
      socket.once('error', () => stream.destroy())
      splice(stream, socket)
    }, (message) => {
      if (live !== null) live.lastSeen = Date.now()
      if (stage === 'auth') {
        const auth = AuthSchema.safeParse(message)
        if (!auth.success) return refuse('key', 'expected auth')
        const deployment = this.deps.deployment()
        if (auth.data.deployment !== deployment.deploymentId) return refuse('deployment', 'this key belongs to another deployment')
        const key = this.deps.db.prepare('SELECT key_id, site_id, revoked_at FROM site_keys WHERE public_key = ?').get(auth.data.publicKey)
        if (key === undefined || key.revoked_at !== null) return refuse('key', 'this key is not enrolled or was revoked; pair again')
        if (!verifyWith(auth.data.publicKey, challengeText({ nonce, deployment: deployment.deploymentId, publicKey: auth.data.publicKey, epochSeen: auth.data.epochSeen }), auth.data.signature)) {
          return refuse('signature', 'the signature does not verify')
        }
        site = this.deps.sites.byId(String(key.site_id))
        keyId = String(key.key_id)
        if (site === null) return refuse('key', 'the site of this key is gone')
        if (auth.data.epochSeen > deployment.epoch) {
          refuse('epoch', `a newer brain (epoch ${auth.data.epochSeen}) exists; this one (epoch ${deployment.epoch}) stops`)
          this.deps.newerBrain(auth.data.epochSeen, site.name)
          return
        }
        const known = site
        const accept = (): void => {
          // The first connection with a rotated key retires the keys before it.
          this.deps.db.prepare("UPDATE site_keys SET revoked_at = ?, reason = 'rotated' WHERE site_id = ? AND key_id != ? AND revoked_at IS NULL AND created_at < (SELECT created_at FROM site_keys WHERE key_id = ?)")
            .run(this.deps.now().toISOString(), known.siteId, keyId, keyId)
          stage = 'hello'
          mux.control({ type: 'welcome', epoch: deployment.epoch, deployment: deployment.deploymentId, site: known.name })
        }
        const twin = this.live.get(known.siteId)
        if (twin === undefined || twin.keyId !== keyId) return accept()
        // One key, one link: only a copied key keeps two links alive. A laptop that lost its
        // network reconnects before its old link times out, so the twin must answer a ping to count.
        const asked = Date.now()
        twin.mux.control({ type: 'ping', t: asked })
        setTimeout(() => {
          if (ws.readyState !== ws.OPEN) return
          if (this.live.get(known.siteId) !== twin || twin.lastSeen < asked) {
            this.drop(known.siteId, 'gone', 'replaced by a reconnect with the same key')
            return accept()
          }
          this.deps.db.prepare("UPDATE site_keys SET revoked_at = ?, reason = 'duplicate connection' WHERE key_id = ?").run(this.deps.now().toISOString(), keyId)
          this.drop(known.siteId, 'refused', 'a second connection used the same key')
          refuse('duplicate', 'a second connection used this key; the site is suspended until it pairs again')
          this.deps.tell(`Two machines connected as ${known.name} with the same key, so I closed both and suspended it. If you did not copy that key, revoke it everywhere; then pair again with /site pair as ${known.name}.`, `site-duplicate:${keyId}`, null)
          this.deps.ledger.append({ kind: 'site.duplicate', actor: 'link', subject: known.siteId, data: { keyId } })
        }, TWIN_PROBE_MS).unref()
        return
      }
      if (stage === 'hello') {
        // The version first: another version's hello may have another shape.
        if (message.type === 'hello' && message.contract !== LINK_VERSION) {
          const theirs = Number.isSafeInteger(message.contract) ? String(message.contract) : 'unknown'
          return refuse('version', `the site speaks link version ${theirs} and the brain ${LINK_VERSION}: update the site`)
        }
        const hello = HelloSchema.safeParse(message)
        if (!hello.success) return refuse('hello', 'expected hello')
        if (hello.data.installId !== site!.installId) return refuse('key', 'this key belongs to another install')
        stage = 'live'
        live = this.open(site!, keyId, ws, mux, hello.data)
        return
      }
      if (message.type === 'ping') return mux.control({ type: 'pong', t: message.t ?? null })
      if (message.type === 'rotate' && live !== null) return this.rotate(live, message, mux)
      const bye = ByeSchema.safeParse(message)
      // A goodbye ends the link now: its Tickets wait from this moment.
      if (bye.success && live !== null) {
        live.bye = bye.data.reason
        this.drop(live.siteId, bye.data.reason, `bye: ${bye.data.reason}`)
      }
    })
    const timer = setTimeout(() => {
      if (stage !== 'live') ws.close(4000, 'handshake timed out')
    }, HANDSHAKE_MS)
    ws.on('message', (data: Buffer, binary: boolean) => {
      if (live !== null) live.lastSeen = Date.now()
      if (binary) mux.receive(Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as ArrayBuffer))
    })
    ws.on('error', () => {})
    ws.once('close', () => {
      clearTimeout(timer)
      mux.close()
      if (live !== null && this.live.get(live.siteId) === live) this.closed(live, live.bye ?? 'gone', live.bye === null ? 'the connection closed' : `bye: ${live.bye}`)
    })
    mux.control({ type: 'challenge', nonce })
  }

  /** A new key for a linked site, vouched for by its current key over the live link. */
  private rotate(live: Live, message: Record<string, unknown>, mux: Mux): void {
    const current = this.deps.db.prepare('SELECT public_key FROM site_keys WHERE key_id = ? AND revoked_at IS NULL').get(live.keyId)
    const next = message.publicKey
    if (current === undefined || !isSitePublicKey(next)) return
    if (!verifyWith(String(current.public_key), Buffer.from(`daemon-rotate/1\n${next}`, 'utf8'), message.signature)) return
    if (this.deps.db.prepare('SELECT 1 FROM site_keys WHERE public_key = ?').get(next) === undefined) {
      this.deps.db.prepare('INSERT INTO site_keys (key_id, site_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(uuidv7(), live.siteId, next, fingerprint(next), this.deps.now().toISOString())
      this.deps.ledger.append({ kind: 'site.key-rotated', actor: 'link', subject: live.siteId, data: { fingerprint: fingerprint(next) } })
    }
    mux.control({ type: 'rotated', fingerprint: fingerprint(next) })
  }

  private open(site: SiteRow, keyId: string, ws: WebSocket, mux: Mux, hello: Hello): Live {
    const at = this.deps.now()
    const skewMs = hello.clockMs - at.getTime()
    const linkId = uuidv7(at.getTime())
    this.deps.db.prepare('INSERT INTO site_links (link_id, site_id, opened_at, skew_ms, hello) VALUES (?, ?, ?, ?, ?)').run(linkId, site.siteId, at.toISOString(), skewMs, JSON.stringify(hello))
    if (site.platform !== hello.platform) this.deps.db.prepare('UPDATE sites SET platform = ? WHERE site_id = ?').run(hello.platform, site.siteId)
    const live: Live = { siteId: site.siteId, keyId, ws, mux, linkId, hello, lastSeen: Date.now(), bye: null }
    this.live.set(site.siteId, live)
    this.offline.delete(site.siteId)
    this.deps.ledger.append({ kind: 'site.online', actor: 'link', subject: site.siteId, data: { name: site.name, skewMs, audit: hello.audit.ok, folders: hello.folders.length } })
    if (Math.abs(skewMs) > this.deps.policy().maxSkewSeconds * 1000) {
      this.deps.tell(`${site.name}'s clock is ${Math.round(Math.abs(skewMs) / 1000)} s ${skewMs > 0 ? 'ahead of' : 'behind'} this machine. Nothing depends on it, but its commit dates will show it.`, `site-skew:${linkId}`, null)
    }
    this.deps.changed?.(site.siteId, true)
    return live
  }

  private closed(live: Live, reason: Offline['reason'], detail: string): void {
    this.live.delete(live.siteId)
    live.mux.close()
    const at = this.deps.now().toISOString()
    this.offline.set(live.siteId, { since: at, reason })
    this.deps.db.prepare('UPDATE site_links SET closed_at = ?, reason = ? WHERE link_id = ?').run(at, detail.slice(0, 200), live.linkId)
    this.deps.ledger.append({ kind: 'site.offline', actor: 'link', subject: live.siteId, data: { reason, detail } })
    this.deps.changed?.(live.siteId, false)
  }

  private drop(siteId: string, reason: Offline['reason'], detail: string): void {
    const live = this.live.get(siteId)
    if (live === undefined) return
    this.closed(live, reason, detail)
    live.ws.terminate()
  }

  /** Pings every live link; one that sent nothing for `offlineAfterSeconds` is gone (a sleeping laptop says no goodbye). */
  private beat(): void {
    const { offlineAfterSeconds } = this.deps.policy()
    const now = Date.now()
    for (const live of [...this.live.values()]) {
      if (now - live.lastSeen > offlineAfterSeconds * 1000) this.drop(live.siteId, live.bye ?? 'gone', 'no heartbeat')
      else live.mux.control({ type: 'ping', t: now })
    }
  }

  /** After a kernel restart: the last recorded period of a machine that has not linked since. */
  private lastPeriod(siteId: string): Offline {
    const row = this.deps.db.prepare('SELECT closed_at, opened_at, reason FROM site_links WHERE site_id = ? ORDER BY opened_at DESC LIMIT 1').get(siteId)
    if (row === undefined) return { since: this.deps.now().toISOString(), reason: 'never' }
    const reason = String(row.reason ?? '')
    return { since: String(row.closed_at ?? row.opened_at), reason: reason.includes('sleeping') ? 'sleeping' : reason.includes('stopping') ? 'stopping' : 'gone' }
  }
}

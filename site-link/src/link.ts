import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { SiteInstall } from '@daemon/contract'
import { type HandsTarget, openHandsSocket } from '@daemon/core'
import { type ChromeShare, serveChrome } from './chrome.ts'
import { guardHands } from './guard.ts'
import { Backoff, type ByeReason, type Hello, LINK_VERSION, Mux, REFUSED_KEY_RETRY_MS, type RefusalCode, SITE_TARGETS, challengeText, publicOf, signWith, splice } from '@daemon/link'

/**
 * The site link: the one process on a site install besides the hands daemon. It dials
 * out to the brain, proves its key, says hello, and then relays bytes: the brain's `hands` streams
 * to this machine's hands daemon (only while the audit passes), and children's broker, baton and
 * proxy connections from loopback forwarders to the brain. It never starts a process, never acts as
 * the owner on a frame's say-so, and writes one validated integer: the epoch it has seen.
 */

export interface Audit {
  readonly installed: boolean
  readonly ok: boolean
  readonly detail: string
}

export interface SiteLinkDeps {
  readonly install: SiteInstall
  readonly installId: string
  /** The current private key, read at every dial. */
  readonly key: () => string
  /** A rotation the owner started (`daemon site rotate`): the new key, and how to make it the current one. */
  readonly rotation?: { readonly next: () => string | null, readonly adopt: () => void }
  readonly hands: HandsTarget & { readonly root: string }
  readonly platform: Hello['platform']
  readonly audit: () => Promise<Audit>
  readonly libraryHash: () => string | null
  /** A higher brain epoch was accepted: written to `install.yaml`. */
  readonly saveEpoch: (epoch: number) => void
  readonly status: (state: LinkStatus) => void
  readonly log: (line: string) => void
  /** The owner's Chrome, if they share it (`chrome on`): answered on `chrome` streams. */
  readonly chrome?: ChromeShare
  readonly heartbeatMs?: number
  readonly offlineAfterMs?: number
  readonly random?: () => number
}

export interface LinkStatus {
  readonly state: 'connecting' | 'linked' | 'refused' | 'waiting'
  readonly since: string
  readonly detail: string
  readonly epochSeen: number
}

const WAKE_TICK_MS = 5000
/** A tick this late means the machine slept. */
const WAKE_GAP_MS = 15_000
const AUDIT_EVERY_MS = 6 * 3_600_000

export class SiteLink {
  private readonly deps: SiteLinkDeps
  private readonly backoff: Backoff
  private readonly forwarders = new Map<typeof SITE_TARGETS[number], net.Server>()
  private ports: Record<typeof SITE_TARGETS[number], number> | null = null
  private ws: WebSocket | null = null
  private mux: Mux | null = null
  private live = false
  private stopped = false
  private epochSeen: number
  private audit: Audit = { installed: false, ok: false, detail: 'not checked yet' }
  private auditedAt = 0
  private lastFromBrain = 0
  private timer: NodeJS.Timeout | undefined
  private beat: NodeJS.Timeout | undefined
  private wake: NodeJS.Timeout | undefined
  private lastTick = Date.now()
  private folders: SiteInstall['folders']

  constructor(deps: SiteLinkDeps) {
    this.deps = deps
    this.backoff = new Backoff(deps.random)
    this.epochSeen = deps.install.epochSeen
    this.folders = deps.install.folders
  }

  get linked(): boolean {
    return this.live
  }

  async start(): Promise<void> {
    const ports: Partial<Record<typeof SITE_TARGETS[number], number>> = {}
    for (const target of SITE_TARGETS) {
      const server = net.createServer(socket => this.forward(target, socket))
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      this.forwarders.set(target, server)
      ports[target] = (server.address() as net.AddressInfo).port
    }
    this.ports = ports as Record<typeof SITE_TARGETS[number], number>
    this.wake = setInterval(() => this.tick(), WAKE_TICK_MS)
    this.beat = setInterval(() => this.heartbeat(), this.deps.heartbeatMs ?? 15_000)
    await this.dial()
  }

  /**
   * The owner offered or withdrew a folder (`daemon site offer|withdraw` rewrote `install.yaml`): the
   * hands guard uses the new list at once, and a live link dials again so the brain gets a new hello.
   */
  offersChanged(folders: SiteInstall['folders']): void {
    if (JSON.stringify(folders) === JSON.stringify(this.folders)) return
    this.folders = folders
    if (this.stopped || !this.live) return
    this.deps.log(`offered folders changed (${Object.keys(folders).join(', ') || 'none'}); dialling again so the brain sees them`)
    this.redial()
  }

  /** A clean stop says why, so the brain can tell "stopped" from "vanished". */
  async stop(reason: ByeReason = 'stopping'): Promise<void> {
    this.stopped = true
    clearTimeout(this.timer)
    clearInterval(this.beat)
    clearInterval(this.wake)
    if (this.live) this.mux?.control({ type: 'bye', reason })
    await new Promise(resolve => setTimeout(resolve, 50))
    this.ws?.close()
    this.mux?.close()
    for (const server of this.forwarders.values()) server.close()
  }

  private async dial(): Promise<void> {
    if (this.stopped) return
    clearTimeout(this.timer)
    if (Date.now() - this.auditedAt > AUDIT_EVERY_MS) {
      this.audit = await this.deps.audit().catch((error: unknown) => ({ installed: false, ok: false, detail: `the audit could not run: ${String(error).slice(0, 120)}` }))
      this.auditedAt = Date.now()
    }
    let ws: WebSocket
    try {
      const url = linkUrl(this.deps.install.brain)
      this.report('connecting', `dialling ${url}`)
      ws = new WebSocket(url)
    } catch (error) {
      return this.retry(`cannot dial: ${String(error)}`)
    }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    const keyPem = this.deps.key()
    const keyPublic = publicOf(keyPem)
    let refused: RefusalCode | null = null
    const mux = new Mux({ send: f => ws.send(f) }, 'site', (target, stream) => void this.serve(target, stream), (message) => {
      this.lastFromBrain = Date.now()
      if (message.type === 'challenge' && typeof message.nonce === 'string') {
        const input = { nonce: message.nonce, deployment: this.deps.install.deployment, publicKey: keyPublic, epochSeen: this.epochSeen }
        mux.control({ type: 'auth', deployment: input.deployment, publicKey: keyPublic, epochSeen: this.epochSeen, signature: signWith(keyPem, challengeText(input)) })
      } else if (message.type === 'welcome' && typeof message.epoch === 'number' && Number.isSafeInteger(message.epoch)) {
        // A brain with a lower epoch than one this site has served is an old brain: refuse it.
        if (message.epoch < this.epochSeen) {
          refused = 'epoch'
          this.deps.log(`refused a brain at epoch ${message.epoch}; this site has seen epoch ${this.epochSeen}`)
          ws.close()
          return
        }
        if (message.epoch > this.epochSeen) {
          this.epochSeen = message.epoch
          this.deps.saveEpoch(message.epoch)
        }
        mux.control(this.hello())
        this.live = true
        this.backoff.reset()
        this.report('linked', `linked to ${this.deps.install.brain} at epoch ${this.epochSeen}`)
      } else if (message.type === 'refused') {
        refused = (typeof message.code === 'string' ? message.code : 'key') as RefusalCode
        this.deps.log(`the brain refused the link: ${String(message.message ?? message.code)}`)
        this.report('refused', String(message.message ?? message.code).slice(0, 200))
      } else if (message.type === 'ping') {
        mux.control({ type: 'pong', t: message.t ?? null })
      } else if (message.type === 'rotated') {
        // The brain holds the new key: use it from the next connection on, which revokes the old one.
        this.deps.rotation?.adopt()
        this.deps.log('key rotated; reconnecting with the new key')
        ws.close()
      }
    })
    this.mux = mux
    ws.onmessage = (event: MessageEvent) => {
      this.lastFromBrain = Date.now()
      if (event.data instanceof ArrayBuffer) mux.receive(Buffer.from(event.data))
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.live = false
      mux.close()
      if (this.stopped) return
      // A refused key or version stops the fast retries.
      if (refused === 'key' || refused === 'signature' || refused === 'deployment' || refused === 'version' || refused === 'duplicate' || refused === 'epoch') {
        this.schedule(REFUSED_KEY_RETRY_MS, refused === 'version' ? 'refused: update this site' : 'refused: pair again (daemon site join)')
      } else {
        this.retry('the connection closed')
      }
    }
    ws.onerror = () => {}
  }

  private hello(): Hello {
    const p = this.ports!
    return {
      type: 'hello', contract: LINK_VERSION, installId: this.deps.installId, platform: this.deps.platform, handsRoot: this.deps.hands.root,
      forwarders: { broker: `http://127.0.0.1:${p.broker}`, baton: `http://127.0.0.1:${p.baton}`, proxy: `http://127.0.0.1:${p.proxy}` },
      folders: Object.entries(this.folders).map(([name, f]) => ({ name, path: f.path, access: f.access })),
      libraryHash: this.deps.libraryHash(), audit: this.audit, clockMs: Date.now(),
    }
  }

  /** The brain's streams: only `hands`, and only while this machine's audit passes. */
  private async serve(target: string, stream: Duplex): Promise<void> {
    stream.on('error', () => {})
    if (target === 'chrome') return serveChrome(stream, this.deps.chrome)
    if (target !== 'hands') return void stream.destroy(new Error('unknown target'))
    if (!this.audit.ok) return void stream.destroy(new Error(`audit-failed: ${this.audit.detail}`))
    try {
      guardHands(stream, await openHandsSocket(this.deps.hands), () => Object.values(this.folders))
    } catch (error) {
      stream.destroy(new Error(`hands unavailable: ${String(error).slice(0, 120)}`))
    }
  }

  private forward(target: typeof SITE_TARGETS[number], socket: net.Socket): void {
    socket.on('error', () => {})
    if (!this.live || this.mux === null) return void socket.destroy()
    splice(socket, this.mux.open(target))
  }

  private heartbeat(): void {
    if (!this.live || this.ws === null) return
    if (Date.now() - this.lastFromBrain > (this.deps.offlineAfterMs ?? 45_000)) {
      this.deps.log('no word from the brain; dialling again')
      this.ws.close()
      return
    }
    this.mux?.control({ type: 'ping', t: Date.now() })
    const next = this.deps.rotation?.next() ?? null
    if (next !== null) {
      const publicKey = publicOf(next)
      this.mux?.control({ type: 'rotate', publicKey, signature: signWith(this.deps.key(), rotationText(publicKey)) })
    }
  }

  /** A late tick means the machine slept: drop the dead socket and dial at once. */
  private tick(): void {
    const now = Date.now()
    const gap = now - this.lastTick
    this.lastTick = now
    if (gap < WAKE_GAP_MS || this.stopped) return
    this.deps.log(`woke after ${Math.round(gap / 1000)} s`)
    this.backoff.woke(now)
    this.redial()
  }

  /** Drops the current socket, if any, and dials at once. */
  private redial(): void {
    const ws = this.ws
    this.ws = null
    this.live = false
    this.mux?.close()
    ws?.close()
    void this.dial()
  }

  private retry(detail: string): void {
    this.schedule(this.backoff.next(Date.now()), detail)
  }

  private schedule(ms: number, detail: string): void {
    if (this.stopped) return
    this.report('waiting', `${detail}; next try in ${Math.round(ms / 1000)} s`)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.dial(), ms)
  }

  private report(state: LinkStatus['state'], detail: string): void {
    this.deps.status({ state, since: new Date().toISOString(), detail, epochSeen: this.epochSeen })
  }
}

/** What the old key signs to vouch for the new one. */
export function rotationText(publicKey: string): Buffer {
  return Buffer.from(`daemon-rotate/1\n${publicKey}`, 'utf8')
}

/** `https://link.<name>` → `wss://link.<name>/link/connect`. Plain `ws:` only to loopback (tests). */
export function linkUrl(brain: string): string {
  const url = new URL(brain)
  if (url.protocol === 'http:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error(`${brain}: a brain off this machine is reached over https only`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/link/connect'
  return url.toString()
}

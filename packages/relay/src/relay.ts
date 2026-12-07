import type { ModelBroker } from '@daemon/broker'
import type { HandsPaths, MethodResult, SiteLayoutMeasured } from '@daemon/contract'
import { HandsClient, type HandsTarget, type KernelClient } from '@daemon/core'
import { runCheck, runRequested } from './check.ts'
import { type LegDeps, runLeg } from './leg.ts'
import { type SitesPipe, placeFrom, proxyWith } from './place.ts'

export { placeholderToken, runLeg } from './leg.ts'
export { checkerPrompt } from './checker-prompt.ts'
export { campaignPrompt, ritualPrompt } from './ritual.ts'

/**
 * The relay: takes runnable Tickets from the kernel and runs each as a leg in the
 * hands world, and runs open checks. At most `maxLegs` sessions run at once, plus `reservedSlots`
 * kept free for a person's explicit `quick`/`task` request so new work never waits behind campaigns. Legs the kernel still
 * thinks are running when the relay starts lost their host: their children died with their
 * bridges, so they end as `interrupted` (not a crash) and the next leg starts from the baton.
 * Workers' `baton_run` requests are served every tick, outside the slots: a leg waits on each.
 */
export class Relay {
  private readonly deps: LegDeps
  private readonly maxLegs: number
  private readonly reservedSlots: number
  private readonly tickMs: number
  private readonly running = new Map<string, Promise<unknown>>()
  private readonly abort = new AbortController()
  private timer: NodeJS.Timeout | undefined

  constructor(deps: {
    kernel: KernelClient, hands: HandsPaths, broker: ModelBroker, dbPath: string, maxLegs: number, reservedSlots?: number
    tickMs?: number, pollMs?: number, endpoints: LegDeps['endpoints'], sitesPipe?: SitesPipe
  }) {
    this.deps = {
      kernel: deps.kernel, hands: deps.hands, broker: deps.broker, endpoints: deps.endpoints, dbPath: deps.dbPath,
      ...deps.pollMs === undefined ? {} : { pollMs: deps.pollMs }, ...deps.sitesPipe === undefined ? {} : { sitesPipe: deps.sitesPipe },
    }
    this.maxLegs = deps.maxLegs
    this.reservedSlots = deps.reservedSlots ?? 0
    this.tickMs = deps.tickMs ?? 2000
  }

  async start(): Promise<void> {
    await this.announceBroker()
    await this.endLostLegs()
    this.schedule()
  }

  /**
   * A new kernel: its baton and proxy ports may differ and it does not know this broker. Legs whose end
   * it never heard are closed here; a leg still in flight ends itself.
   */
  async kernelRestarted(): Promise<void> {
    Object.assign(this.deps.endpoints, await this.deps.kernel.call('hands.endpoints', {}))
    await this.announceBroker()
    await this.endLostLegs()
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer)
    this.abort.abort()
    await Promise.allSettled(this.running.values())
  }

  /** A site's children reach this broker through the link. */
  private async announceBroker(): Promise<void> {
    await this.deps.kernel.call('link.broker', { url: new URL(this.deps.broker.urlFor('x')).origin })
  }

  private async endLostLegs(): Promise<void> {
    const { legs } = await this.deps.kernel.call('relay.openLegs', {})
    for (const leg of legs) {
      if (!this.running.has(leg.ticketId)) await this.deps.kernel.call('legs.end', { legId: leg.legId, ended: 'interrupted', rounds: 0, error: 'the host restarted during the leg' })
    }
  }

  /** Ticket ids with a leg in flight. */
  get active(): string[] {
    return [...this.running.keys()]
  }

  private schedule(): void {
    if (this.abort.signal.aborted) return
    this.timer = setTimeout(() => void this.tick().finally(() => this.schedule()), this.tickMs)
  }

  private async tick(): Promise<void> {
    await this.serveRuns()
    await this.serveProbes()
    await this.serveWatches()
    const total = this.maxLegs + this.reservedSlots
    if (this.running.size >= total) return
    // No work is taken for this machine while its hands daemon is unreachable, so a slow start costs no
    // restarts; a remote site's work does not wait on it (a hosted brain may have none).
    let localUp = true
    try {
      (await HandsClient.connect(this.deps.hands, 2000)).close()
    } catch {
      localUp = false
    }
    let tickets: Array<{ ticketId: string, explicit: boolean, local: boolean }>
    let checks: Array<{ checkId: string, ticketId: string, local: boolean }>
    try {
      ;({ checks } = await this.deps.kernel.call('checks.pending', {}))
      ;({ tickets } = await this.deps.kernel.call('relay.runnable', { max: Math.min(16, total + this.running.size) }))
    } catch {
      return
    }
    // Checks first: each one unblocks a campaign. They share the non-reserved slots with legs.
    for (const { checkId, ticketId, local } of checks) {
      if (this.running.has(ticketId) || this.running.size >= this.maxLegs || (local && !localUp)) continue
      this.launch(ticketId, () => runCheck(this.deps, checkId, this.abort.signal))
    }
    for (const { ticketId, explicit, local } of tickets) {
      if (this.running.has(ticketId) || (local && !localUp)) continue
      if (this.running.size >= (explicit ? total : this.maxLegs)) continue
      this.launch(ticketId, () => runLeg(this.deps, ticketId, this.abort.signal))
    }
  }

  private async serveRuns(): Promise<void> {
    let runs: Array<{ runId: string, ticketId: string, criterion: string, command: string, timeoutSeconds: number }>
    try {
      ;({ runs } = await this.deps.kernel.call('runs.claim', { max: 4 }))
    } catch {
      return
    }
    // Not awaited, and not held at shutdown: a run never throws, and the kernel answers the worker if the host goes away.
    for (const run of runs) void runRequested(this.deps, run)
  }

  /** Watch probes in a site's folder: not awaited and outside the slots, like `baton_run`. */
  private async serveWatches(): Promise<void> {
    let jobs: MethodResult<'watches.claim'>['jobs']
    try {
      ;({ jobs } = await this.deps.kernel.call('watches.claim', { max: 2 }))
    } catch {
      return
    }
    for (const job of jobs) {
      void (async () => {
        try {
          const place = placeFrom(this.deps, await this.deps.kernel.call('sites.machine', { name: job.site }))
          const hands = await HandsClient.connect(place.target, 2000)
          try {
            if ('measure' in job) {
              const measured = await hands.measure(job.measure.kind, job.measure.path)
              await this.deps.kernel.call('watches.complete', { jobId: job.jobId, measured: measured as Record<string, number> | null })
              return
            }
            const r = await hands.watch({ watchId: job.watchId, cwd: job.cwd, command: job.command, timeoutSeconds: job.timeoutSeconds, ...job.proxyToken ? { proxy: proxyWith(place.proxyUrl, `watch-${job.watchId}`, job.proxyToken) } : {} })
            await this.deps.kernel.call('watches.complete', { jobId: job.jobId, exitCode: r.exitCode, output: r.output.slice(-16 * 1024), timedOut: r.timedOut, ms: r.ms })
          } finally {
            hands.close()
          }
        } catch (e) {
          await this.deps.kernel.call('watches.complete', { jobId: job.jobId, error: (e instanceof Error ? e.message : String(e)).slice(0, 2000) }).catch(() => {})
        }
      })()
    }
  }

  /** Field notes' `tools` probes: fixed templates, run in the hands world, answered to the kernel. */
  private async serveProbes(): Promise<void> {
    let probes: MethodResult<'probes.claim'>['probes']
    try {
      ;({ probes } = await this.deps.kernel.call('probes.claim', { max: 2 }))
    } catch {
      return
    }
    for (const job of probes) {
      const { jobId } = job
      try {
        const hands = await HandsClient.connect(await this.machine(job.site), 2000)
        try {
          if (job.kind === 'layout') await this.deps.kernel.call('probes.complete', { jobId, layout: await hands.measure('layout', job.path) as SiteLayoutMeasured | null })
          else if (job.kind === 'egress') await this.deps.kernel.call('probes.complete', { jobId, egress: await hands.egress(job.proxyPort) })
          else await this.deps.kernel.call('probes.complete', { jobId, probe: await hands.probeTools(job.names) })
        } finally {
          hands.close()
        }
      } catch (e) {
        await this.deps.kernel.call('probes.complete', { jobId, error: (e instanceof Error ? e.message : String(e)).slice(0, 2000) }).catch(() => {})
      }
    }
  }

  /** The hands of a machine by name: this one's, or a linked site's through the kernel. */
  private async machine(name: string): Promise<HandsTarget> {
    return placeFrom(this.deps, await this.deps.kernel.call('sites.machine', { name })).target
  }

  private launch(key: string, run: () => Promise<unknown>): void {
    const job = run().catch(() => undefined).finally(() => this.running.delete(key))
    this.running.set(key, job)
  }
}

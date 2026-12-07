import type { DatabaseSync } from 'node:sqlite'
import { dailyScales, defaultCodexLogRoots, readCodexEvents, soloIncrements } from '@daemon/budget'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { recordQuotaScales } from '../quota.ts'
import { localDay } from './meter.ts'

/**
 * The quota learner on the kernel clock: once at boot and once
 * per local day, it reads the owner's Codex logs and stores the daily scales the meter admits with.
 * It replaces running `budget/src/cli.ts --record` by hand, which cannot reach a boot-started kernel.
 */
export class QuotaLearner {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly policy: PolicyStore
  private readonly codexHome: string
  private learnedDay: string | null = null
  private running: Promise<void> | null = null

  constructor(deps: { db: DatabaseSync, ledger: Ledger, policy: PolicyStore, codexHome: string }) {
    this.db = deps.db
    this.ledger = deps.ledger
    this.policy = deps.policy
    this.codexHome = deps.codexHome
  }

  /** Called by the clock. */
  tick(now: Date): void {
    const day = localDay(now)
    if (this.running !== null || this.learnedDay === day) return
    this.learnedDay = day
    this.running = this.learn(now).finally(() => { this.running = null })
  }

  /** Waits for a run in flight, so the kernel never closes os.db under it. */
  async settle(): Promise<void> {
    await this.running
  }

  private async learn(now: Date): Promise<void> {
    try {
      const { policy } = this.policy.current()
      const events = await readCodexEvents(defaultCodexLogRoots(this.codexHome))
      recordQuotaScales(this.db, this.ledger, dailyScales(soloIncrements(events, policy.models)), now)
    } catch (error) {
      this.ledger.append({ kind: 'quota.failed', actor: 'budget', data: { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) } })
    }
  }
}

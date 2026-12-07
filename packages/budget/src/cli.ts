import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, openReadOnly, readCurrentPolicy } from '@daemon/core'
import { defaultCodexLogRoots, readCodexEvents } from './codex-log.ts'
import { soloIncrements } from './increments.ts'
import { assessHealth, estimators, prequential } from './prequential.ts'
import { dailyScales, ownModelScales, trailingWindow } from './scale.ts'

/**
 * `node packages/budget/src/cli.ts [--record] [--codex-home DIR]`
 *
 * Learns the quota scale from the owner's Codex logs, prints the prequential health of the quota
 * unit, and with `--record` stores the daily scales through the kernel. Reads Policy (the credit
 * table and thresholds) from os.db read-only, so the kernel must have booted once.
 */

const { values } = parseArgs({
  options: {
    'record': { type: 'boolean', default: false },
    'codex-home': { type: 'string', default: homedir() },
  },
})

const paths = resolvePaths()
const db = openReadOnly(paths.dbPath)
const { revision, policy } = readCurrentPolicy(db)
db.close()

const events = await readCodexEvents(defaultCodexLogRoots(values['codex-home']))
const increments = soloIncrements(events, policy.models)
const pricedCount = increments.filter(i => i.credits !== null).length
const unpriced = [...new Set(increments.filter(i => i.credits === null).map(i => i.model))]
const window = policy.quota.conservativeWindowDays

const pct = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(0)}%`
console.log(`Policy revision ${revision}; Codex token events ${events.length}; solo increments ${increments.length} (${pricedCount} on priced models)`)
if (unpriced.length > 0) console.log(`Models without a published price (left out of the credit unit): ${unpriced.join(', ')}`)

console.log(`\nPrequential check: each day predicted only from the ${window} days before it`)
for (const [name, estimate] of Object.entries(estimators)) {
  const r = prequential(increments, estimate, window)
  console.log(`  ${name.padEnd(12)} days ${String(r.days).padStart(3)}  signed ${pct(r.signedErrorPct).padStart(5)}  WAPE ${r.wapePct.toFixed(0).padStart(3)}%  under-predicted ${r.underPredictedDays}/${r.days} (${(r.underPredictedShare * 100).toFixed(0)}%)  worst running ${r.worstRunningPts.toFixed(0)} pts`)
}

const admission = assessHealth(prequential(increments, estimators.conservative, window), policy.quota.health)
console.log(`\nAdmission unit (conservative scale): ${admission.healthy ? 'HEALTHY' : `FALLBACK to halt-on-first-limit-error (${admission.reasons.join('; ')})`}`)

const today = new Date().toISOString().slice(0, 10)
const recent = trailingWindow(increments, today, window)
const s = estimators.conservative(recent)
if (s !== null) {
  const creditsPerWeeklyPct = 1 / (s * policy.quota.weeklyPerPrimary)
  console.log(`Current conservative s = ${(s * 1000).toFixed(1)} primary-% per 1000 credits; 1 weekly-% ≈ ${creditsPerWeeklyPct.toFixed(1)} credits`)
} else {
  console.log(`No day in the last ${window} days has enough priced usage to set s; admission uses the flat-margin fallback until one does.`)
}
const own = ownModelScales(recent, policy.quota.ownScaleDriftPct, policy.quota.ownScaleMinDays)
console.log(own.size === 0 ? 'No model drifts enough to need its own scale.' : `Models with their own scale: ${[...own].map(([m, v]) => `${m} ${(v * 1000).toFixed(1)}`).join(', ')}`)

if (values.record) {
  const scales = dailyScales(increments)
  const client = await KernelClient.connectTo(paths)
  const { stored } = await client.call('quota.recordScales', { scales })
  client.close()
  console.log(`\nRecorded ${stored} daily scales through the kernel.`)
}

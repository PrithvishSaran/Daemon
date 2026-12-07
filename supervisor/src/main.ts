import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { loadConfig } from './config.ts'
import { Supervisor } from './supervisor.ts'

/** Process entry point: the long-lived process Task Scheduler starts at boot. */

const paths = resolvePaths()
const supervisor = new Supervisor(paths, loadConfig(paths))
await supervisor.start()

let stopping = false
async function shutdown(): Promise<void> {
  if (stopping) return
  stopping = true
  await supervisor.stop()
  process.exit(0)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => void shutdown())

// `daemon stop` asks by file: Windows has no signal another process can send for a clean stop.
// Cleared only once this supervisor holds the single-instance lock, so a refused second one never eats it.
const shutdownFile = join(paths.supervisorDir, 'SHUTDOWN')
rmSync(shutdownFile, { force: true })
setInterval(() => {
  if (!existsSync(shutdownFile)) return
  rmSync(shutdownFile, { force: true })
  void shutdown()
}, 1000).unref()

import { homedir } from 'node:os'
import { join } from 'node:path'
import { KERNEL_EXIT_NOT_BRAIN, resolvePaths } from '@daemon/contract'
import { buildAdapters, loadGatewayConfig } from './gateway/config.ts'
import { sealForJoin, startKernel } from './kernel.ts'
import { NotBrainError, assertMayRun } from './brain/deployment.ts'

/** Process entry point, started by the supervisor. Prints `kernel ready` once RPC is being served. */

const paths = resolvePaths()
if (process.argv.includes('--seal')) {
  console.log(`kernel seal: ${sealForJoin(paths, 'this install joined a brain elsewhere')}`)
  process.exit(0)
}
// Before anything reads the credential store: a site or a sealed state never builds an adapter.
try {
  assertMayRun(paths)
} catch (error) {
  if (!(error instanceof NotBrainError)) throw error
  console.error(`kernel refused: ${error.message}`)
  process.exit(KERNEL_EXIT_NOT_BRAIN)
}
const kernel = await startKernel({ paths, adapters: buildAdapters(loadGatewayConfig(paths), paths), quotaLearner: { codexHome: process.env.DAEMON_CODEX_HOME ?? homedir() },
  bootAudit: { cli: join(import.meta.dirname, '..', '..', 'hands-daemon', 'src', 'audit-cli.ts') },
  // Sealed (a handover, or a site saw a newer brain): stop, and let the supervisor hold the kernel down.
  onSealed: () => void kernel.stop().finally(() => process.exit(KERNEL_EXIT_NOT_BRAIN)),
})
console.log(`kernel ready pid=${process.pid} pipe=${kernel.paths.pipeName}`)

let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  console.log(`kernel stopping (${signal})`)
  await kernel.stop()
  process.exit(0)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => void shutdown(signal))

// Under the supervisor, stdin is a pipe only the supervisor holds; closing it asks for a clean stop.
// Windows cannot deliver SIGTERM to a Node process, so this is the clean-stop path there. (If the
// supervisor itself is killed, Windows kills the kernel with it; os.db is WAL and crash-safe.)
if (process.argv.includes('--supervised')) {
  process.stdin.resume()
  process.stdin.once('end', () => void shutdown('supervisor stdin closed'))
  process.stdin.once('close', () => void shutdown('supervisor stdin closed'))
}

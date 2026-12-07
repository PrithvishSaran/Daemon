import net from 'node:net'
import { resolvePaths } from '@daemon/contract'
import { loadMigrations } from '../db/migrate.ts'
import { stageBundle, verifyBundle } from './bundle.ts'

/**
 * `node kernel/src/brain/import-cli.ts <bundle folder> [--takeover] [--replace]`, typed
 * on the destination with its stack stopped. It verifies and stages; the kernel applies the bundle
 * at its next start and boots paused with an import report.
 */

const [folder, ...rest] = process.argv.slice(2)
const flags = { takeover: rest.includes('--takeover'), replace: rest.includes('--replace') }
const paths = resolvePaths()

if (folder === undefined) {
  console.error('usage: import-cli.ts <bundle folder> [--takeover] [--replace]')
  process.exit(2)
}
if (await kernelRunning(paths.pipeName)) {
  console.error('The kernel is running here: stop the stack first (the kernel is the only writer of os.db).')
  process.exit(1)
}
const verified = verifyBundle(folder, paths, loadMigrations().length, flags)
if (!verified.ok) {
  console.error(`Refused: ${verified.refused}. Nothing here was changed.`)
  process.exit(1)
}
const staged = stageBundle(folder, paths, flags)
console.log(`Staged ${folder} (deployment ${verified.manifest.deployment?.slice(0, 8) ?? 'from a nightly backup'}, epoch ${verified.manifest.epoch ?? '?'}, schema v${verified.schema}) at ${staged}.`)
console.log('Start the stack: the kernel applies it, sets the current state aside, and starts paused. Read /brain, connect the chat platforms, then /resume.')

function kernelRunning(pipe: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(pipe)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

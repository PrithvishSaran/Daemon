import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { handsPaths, newKey, resolvePaths } from '@daemon/contract'
import { Children } from './children.ts'
import { HandsServer } from './server.ts'

/**
 * The hands daemon: `node hands-daemon/src/main.ts --harness <runtime dir> [--root <dir>]`.
 * It runs as `dsh-hands` once the worker-principal install has run (until then as the owner), spawns ACP children
 * on request from the host, and holds no credential of any kind.
 */
const { values } = parseArgs({ options: { harness: { type: 'string' }, root: { type: 'string' }, max: { type: 'string', default: '4' } } })
if (!values.harness) {
  console.error('usage: node hands-daemon/src/main.ts --harness <dsh runtime dir> [--root <hands root>] [--max <children>]')
  process.exit(2)
}

// `--root` (the startup task, after the worker-principal install) wins over DAEMON_HANDS_ROOT and the owner-account default.
const paths = handsPaths(values.root ?? resolvePaths().handsRoot)
mkdirSync(dirname(paths.keyFile), { recursive: true })
mkdirSync(paths.homesDir, { recursive: true })
mkdirSync(paths.ticketsDir, { recursive: true })

const children = new Children(paths, {
  command: process.execPath,
  args: ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'daemon-hands'],
  cwd: values.harness,
}, Number(values.max))

const key = newKey()
const server = await HandsServer.listen(paths.pipeName, key, children)
writeFileSync(paths.keyFile, key)
console.info(`hands ready pid=${process.pid} pipe=${paths.pipeName} root=${paths.root}`)

const stop = async () => {
  children.killAll()
  await server.close()
  rmSync(paths.keyFile, { force: true })
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

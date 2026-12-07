import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultHarnessDir, resolvePaths } from '@daemon/contract'
import { installHandsProfile } from '@daemon/hands-daemon/profile'
import { install } from './install.ts'

/**
 * `node packages/bundle/src/install-cli.ts [--harness DIR] [--port N]`
 *
 * Changes only daemon's own home (`DAEMON_HOME`, default `~/.daemon`). Machine-level steps (the
 * boot task, the `dsh-hands` account, firewall, protected folders) are separate scripts that need
 * the owner's approval.
 */

const { values } = parseArgs({
  options: {
    harness: { type: 'string', default: defaultHarnessDir() },
    port: { type: 'string', default: '3090' },
  },
})

const paths = resolvePaths()
const harnessDir = values.harness

const done = install({
  paths,
  harnessDir,
  nodePath: process.execPath,
  credentialsPath: join(homedir(), '.dsh', '.credentials.yaml'),
  webPort: Number(values.port),
}, (args) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', ...args], {
    cwd: harnessDir,
    env: { ...process.env, DSH_HOME: paths.dshHome },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  if (result.status !== 0) throw new Error(`dsh ${args.join(' ')} failed with exit code ${result.status}`)
})

// The hands world's profile lives under the hands root (the owner's account until the worker-principal install).
done.push(...installHandsProfile(paths.handsRoot, (args, dshHome) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', ...args], {
    cwd: harnessDir,
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  if (result.status !== 0) throw new Error(`dsh ${args.join(' ')} failed with exit code ${result.status}`)
}, join(import.meta.dirname, '..', '..', 'hands-baton')))

console.log(done.length > 0 ? done.map(line => `- ${line}`).join('\n') : 'Nothing to do: already installed.')
console.log(`Home: ${paths.dshHome}`)
console.log(`Hands root: ${paths.handsRoot}`)

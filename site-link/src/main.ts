import { existsSync, readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { handsPaths, resolvePaths } from '@daemon/contract'
import { runAudit } from './audit.ts'
import { chromeShare } from './chrome.ts'
import { linkFiles, readOsInstallId, readSite, saveEpoch } from './files.ts'
import { SiteLink } from './link.ts'

/**
 * The site link process, started by the supervisor when `install.yaml` says
 * `role: site`. `node site-link/src/main.ts [--root <hands root>]`.
 */

const paths = resolvePaths()
const site = readSite(paths)
const files = linkFiles(paths)
const rootArg = process.argv.indexOf('--root')
const hands = handsPaths(rootArg > 0 ? process.argv[rootArg + 1]! : paths.handsRoot)
const platform = process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin' ? process.platform : 'linux'

const link = new SiteLink({
  install: site,
  installId: readOsInstallId(paths),
  key: () => readFileSync(files.key, 'utf8'),
  rotation: {
    next: () => (existsSync(files.nextKey) ? readFileSync(files.nextKey, 'utf8') : null),
    adopt: () => renameSync(files.nextKey, files.key),
  },
  hands: { pipeName: hands.pipeName, keyFile: hands.keyFile, root: hands.root },
  platform,
  audit: () => runAudit(),
  libraryHash: () => {
    const manifest = join(hands.root, 'library', '.published')
    return existsSync(manifest) ? createHash('sha256').update(readFileSync(manifest)).digest('hex') : null
  },
  saveEpoch: epoch => saveEpoch(paths, epoch),
  status: state => writeFileSync(files.status, JSON.stringify(state, null, 2)),
  log: line => console.log(`${new Date().toISOString()} ${line}`),
  chrome: chromeShare(paths),
})

await link.start()
console.log(`site link started for ${site.name} -> ${site.brain}`)

// `daemon site offer|withdraw` rewrite install.yaml while this runs; a half-written file is skipped.
watchFile(paths.installYaml, { interval: 2000 }, () => {
  try {
    link.offersChanged(readSite(paths).folders)
  } catch (error) {
    console.log(`${new Date().toISOString()} install.yaml unreadable for now: ${String(error).slice(0, 160)}`)
  }
})

let stopping = false
const stop = async (reason: 'stopping' | 'sleeping') => {
  if (stopping) return
  stopping = true
  unwatchFile(paths.installYaml)
  await link.stop(reason)
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => void stop('stopping'))
// Under the supervisor, a closed stdin is the clean stop on Windows.
process.stdin.resume()
process.stdin.once('end', () => void stop('stopping'))

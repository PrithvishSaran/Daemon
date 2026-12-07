import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DaemonPaths, resolvePaths } from '@daemon/contract'
import { loadConfig } from '@daemon/supervisor/config'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { BUNDLE_PACKAGE, type InstallOptions, SETUP_PACKAGE, install } from '../src/install.ts'

const homes: string[] = []
afterEach(() => homes.splice(0).forEach(h => rmSync(h, { recursive: true, force: true })))

function options(): InstallOptions & { paths: DaemonPaths } {
  const home = mkdtempSync(join(tmpdir(), 'daemon-install-'))
  homes.push(home)
  return {
    paths: resolvePaths({ DAEMON_HOME: home }),
    harnessDir: 'C:/deepseek/deepseek-harness',
    nodePath: 'C:/node24/node.exe',
    credentialsPath: 'C:\\Users\\owner\\.dsh\\.credentials.yaml',
    webPort: 3090,
  }
}

/** Stands in for dsh: creates the profile files the way `--from-default-profile` and `plugin add` do. */
function fakeDsh(paths: DaemonPaths, calls: string[][]) {
  const profileDir = (name: string) => join(paths.dshHome, 'profiles', name)
  const writeProfile = (name: string, bundles: string[], dependencies: Record<string, string> = {}) => {
    mkdirSync(profileDir(name), { recursive: true })
    writeFileSync(join(profileDir(name), 'package.json'), JSON.stringify({ dependencies, dsh: { profile: { bundles } } }))
  }
  return (args: readonly string[]) => {
    calls.push([...args])
    if (args.includes('--from-default-profile')) {
      writeProfile('daemon', ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
      writeFileSync(join(profileDir('daemon'), 'cordis.patch.yml'), '# Your patch layer\n[]\n')
    }
    if (args[0] === 'plugin') {
      // `dsh plugin` initializes a missing profile as base-backed, then appends the bundle.
      const name = args[2]!
      const file = join(profileDir(name), 'package.json')
      const old = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }
      const spec = args[4]!
      const added = spec.endsWith('/office') ? '@daemon/office' : name === 'daemon' ? BUNDLE_PACKAGE : SETUP_PACKAGE
      writeProfile(name, [...old.dsh.profile.bundles, added], { ...old.dependencies, [added]: spec })
    }
  }
}

describe('install', () => {
  it('creates the profile, adds the bundle, writes the owner patch and supervisor config', () => {
    const opts = options()
    const calls: string[][] = []
    const done = install(opts, fakeDsh(opts.paths, calls))
    expect(calls.map(c => c[0] === 'plugin' ? `add to ${c[2]}` : 'create')).toEqual(['create', 'add to daemon', 'add to daemon', 'add to daemon-setup'])
    expect(calls.filter(c => c[0] === 'plugin' && c[2] === 'daemon').map(c => c[4]!.split('/').at(-1))).toEqual(['bundle', 'office'])
    expect(done).toHaveLength(8)
    const patch = readFileSync(join(opts.paths.dshHome, 'profiles', 'daemon', 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain('path: "C:/Users/owner/.dsh/.credentials.yaml"')
    const config = loadConfig(opts.paths)
    expect(config.kernel.args.at(-1)).toBe('--supervised')
    expect(config.host?.cwd).toBe('C:/deepseek/deepseek-harness')
    expect(config.host?.args).toEqual(expect.arrayContaining(['--profile', 'daemon', '--port', '3090']))
  })

  it('gives a fresh home the account-free chats and the local owner once, then leaves them to the owner', () => {
    const opts = options()
    install(opts, fakeDsh(opts.paths, []))
    const gatewayFile = join(opts.paths.osHome, 'gateway.yaml')
    expect(parse(readFileSync(gatewayFile, 'utf8'))).toEqual({ credentialsFile: 'C:/Users/owner/.dsh/.credentials.yaml', local: { enabled: true }, web: { enabled: true } })
    expect(parse(readFileSync(opts.paths.ownerFile, 'utf8'))).toEqual({ name: 'Owner', accounts: ['local:owner'] })
    writeFileSync(gatewayFile, 'local:\n  enabled: false\n')
    writeFileSync(opts.paths.ownerFile, 'name: Me\naccounts: [telegram:1]\n')
    expect(install(opts, fakeDsh(opts.paths, []))).toEqual([])
    expect(readFileSync(gatewayFile, 'utf8')).toBe('local:\n  enabled: false\n')
    expect(readFileSync(opts.paths.ownerFile, 'utf8')).toBe('name: Me\naccounts: [telegram:1]\n')
  })

  it('is idempotent and never overwrites an edited owner patch', () => {
    const opts = options()
    const calls: string[][] = []
    install(opts, fakeDsh(opts.paths, calls))
    const patchFile = join(opts.paths.dshHome, 'profiles', 'daemon', 'cordis.patch.yml')
    writeFileSync(patchFile, '- id: my-edit\n  disabled: true\n')
    expect(install(opts, fakeDsh(opts.paths, calls))).toEqual([])
    expect(calls).toHaveLength(4)
    expect(readFileSync(patchFile, 'utf8')).toBe('- id: my-edit\n  disabled: true\n')
  })

  it('offers each add-on once: one the owner removed on the Plugins page is not put back', () => {
    const opts = options()
    const calls: string[][] = []
    install(opts, fakeDsh(opts.paths, calls))
    const manifestFile = join(opts.paths.dshHome, 'profiles', 'daemon', 'package.json')
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
    delete manifest.dependencies['@daemon/office']
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((b: string) => b !== '@daemon/office')
    writeFileSync(manifestFile, JSON.stringify(manifest))
    expect(install(opts, fakeDsh(opts.paths, calls))).toEqual([])
    expect(JSON.parse(readFileSync(join(opts.paths.dshHome, 'profiles', 'daemon', 'daemon-addons.json'), 'utf8'))).toEqual({ offered: ['@daemon/office'] })
  })

  it('adds a missing hands entry to an older supervisor config, keeping edits; an explicit null stays', () => {
    const opts = options()
    install(opts, fakeDsh(opts.paths, []))
    const file = join(opts.paths.supervisorDir, 'supervisor.yaml')
    const without = (text: string, key: string) => text.replace(new RegExp(`\\n${key}:\\n(?: .*\\n)*`), '\n')
    writeFileSync(file, without(without(readFileSync(file, 'utf8'), 'hands'), 'panel').replace('healthIntervalMs: 30000', 'healthIntervalMs: 15000'))
    expect(loadConfig(opts.paths)).toMatchObject({ hands: null, panel: null })
    expect(install(opts, fakeDsh(opts.paths, []))).toEqual([`added the hands daemon to ${file}`, `added the panel to ${file}`])
    expect(loadConfig(opts.paths)).toMatchObject({
      healthIntervalMs: 15000,
      hands: { args: [expect.stringMatching(/main\.ts$/), '--harness', 'C:/deepseek/deepseek-harness'] },
      panel: { args: [expect.stringMatching(/panel.src.main\.ts$/), '3091'] },
    })
    writeFileSync(file, `${without(readFileSync(file, 'utf8'), 'hands').trimEnd()}\nhands: null\n`)
    expect(install(opts, fakeDsh(opts.paths, []))).toEqual([])
    expect(loadConfig(opts.paths).hands).toBeNull()
  })
})

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { afterEach, describe, expect, it } from 'vitest'
// The kernel's own pieces: setup must write exactly what the kernel compiles.
import { loadMigrations, migrate } from '../../../kernel/src/db/migrate.ts'
import { openWriter } from '../../../kernel/src/db/open-writer.ts'
import { Ledger } from '../../../kernel/src/ledger.ts'
import { PolicyStore } from '../../../kernel/src/policy/store.ts'
import { compileRoutine } from '../../../kernel/src/routines/compile.ts'
import { Sites } from '../../../kernel/src/sites/sites.ts'
import { compileWatch } from '../../../kernel/src/watches/compile.ts'
import type { SetupContext } from '../src/context.ts'
import { adoptedSites, starterServices } from '../src/sections/starter.ts'
import type { Prompter } from '../src/terminal.ts'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true, maxRetries: 5 })))

function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'daemon-setup-starter-')))
  dirs.push(dir)
  return dir
}

function scripted(answers: string[]): Prompter & { said: string[] } {
  const said: string[] = []
  const next = () => answers.shift() ?? ''
  return {
    said,
    say: text => { said.push(text) },
    ask: async () => next(),
    secret: async () => next(),
    choose: async (_q, options) => {
      const answer = next()
      return (options.find(o => o.value === answer) ?? options[0]!).value
    },
    confirm: async () => next() !== 'n',
    notice: text => { said.push(text) },
    prompt: async () => next() || null,
  }
}

/** An install with one adopted, measured site `shop` (git, pnpm, a check script). */
function install(): { ctx: SetupContext, repo: string } {
  const home = scratch()
  const paths = resolvePaths({ DAEMON_HOME: home })
  mkdirSync(paths.osHome, { recursive: true })
  const repo = join(scratch(), 'shop')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'tsc' } }))
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '')
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const policy = new PolicyStore(db, ledger)
  policy.ensureSeeded()
  const sites = new Sites({ db, ledger, policy, now: () => new Date(), installId: 'install-test' })
  const site = sites.forFolder(repo)
  db.prepare("UPDATE sites SET adopted = 1, name = 'shop' WHERE site_id = ?").run(site.siteId)
  sites.measure(sites.byId(site.siteId)!)
  db.close()
  return { ctx: { paths, harnessDir: 'C:/h', nodePath: 'node', session: async () => { throw new Error('no dsh needed') } }, repo }
}

describe('setup: starter services', () => {
  it('lists adopted sites read-only and writes the kernel\'s own starter files, each compiling', async () => {
    const { ctx } = install()
    expect(adoptedSites(ctx).map(s => s.name)).toEqual(['shop'])
    const ui = scripted(['shop', 'all'])
    await starterServices(ctx, ui)
    expect(ui.said).toContain('- shop-suite: Runs `pnpm run check` in shop every day at 07:00. Tells you in the digest when it starts failing and when it recovers. Then runs routine shop-fix-red-suite, at most once a week.')
    expect(ui.said.at(-1)).toBe('Turned on: shop-fix-red-suite, shop-suite, shop-bump-vulnerable, shop-deps, shop-uncommitted, shop-unpushed, shop-disk. daemon picks them up within seconds; /watches lists them.')
    const watches = join(ctx.paths.osHome, 'watches')
    expect(compileWatch('shop-suite.md', readFileSync(join(watches, 'shop-suite.md'), 'utf8'), 5).spec.then).toEqual({ routine: 'shop-fix-red-suite', maxPerWeek: 1 })
    expect(compileRoutine('shop-fix-red-suite.md', readFileSync(join(ctx.paths.osHome, 'routines', 'shop-fix-red-suite.md'), 'utf8')).spec.timing).toEqual({ kind: 'on-watch' })
    // A second run offers nothing: every file exists.
    const again = scripted(['shop'])
    await starterServices(ctx, again)
    expect(again.said.at(-1)).toBe('Every starter service that fits shop is on already.')
  })

  it('one by one: a declined watch is not written; a declined routine leaves its watch without then', async () => {
    const { ctx } = install()
    // suite yes / its routine no; deps no; uncommitted, unpushed, disk yes.
    await starterServices(ctx, scripted(['shop', 'pick', 'y', 'n', 'n', 'y', 'y', 'y']))
    const watches = join(ctx.paths.osHome, 'watches')
    expect(compileWatch('shop-suite.md', readFileSync(join(watches, 'shop-suite.md'), 'utf8'), 5).spec.then).toBeUndefined()
    expect(existsSync(join(ctx.paths.osHome, 'routines', 'shop-fix-red-suite.md'))).toBe(false)
    expect(existsSync(join(watches, 'shop-deps.md'))).toBe(false)
    expect(existsSync(join(watches, 'shop-disk.md'))).toBe(true)
  })

  it('no adopted site: says how to adopt one and writes nothing', async () => {
    const home = scratch()
    const ui = scripted([])
    await starterServices({ paths: resolvePaths({ DAEMON_HOME: home }), harnessDir: 'C:/h', nodePath: 'node', session: async () => { throw new Error('x') } }, ui)
    expect(ui.said).toEqual(['No adopted site yet. In chat, send: /adopt <folder> (the folder must be under tickets.attachRoots).'])
  })
})

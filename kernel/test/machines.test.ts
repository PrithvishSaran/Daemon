import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { loadMigrations, migrate } from '../src/db/migrate.ts'
import { openWriter } from '../src/db/open-writer.ts'
import { Ledger } from '../src/ledger.ts'
import { PolicyStore } from '../src/policy/store.ts'
import { HouseRules } from '../src/rules/rules.ts'
import { Briefs } from '../src/sites/brief.ts'
import { Sites } from '../src/sites/sites.ts'
import { handsCommand } from '../src/watches/probes.ts'
import { tempHome } from './helpers.ts'

/** One os.db seen by two installs in turn, as after a move of the brain. */
function setup() {
  const paths = tempHome()
  const db = openWriter(paths.dbPath)
  migrate(db, loadMigrations())
  const ledger = new Ledger(db)
  const policy = new PolicyStore(db, ledger)
  policy.ensureSeeded()
  const now = () => new Date('2026-11-10T07:00:00Z')
  const on = (installId: string) => {
    const sites = new Sites({ db, ledger, policy, now, installId })
    const rules = new HouseRules({ db, ledger, policy, now, digest: () => {} })
    return { sites, rules, briefs: new Briefs({ db, sites, rules, policy: () => policy.current().policy, now }) }
  }
  db.exec(`
    INSERT INTO persons (person_id, class, display_name, created_at) VALUES ('p_o', 'owner', 'Eli', 'x');
    INSERT INTO threads (thread_id, platform, platform_chat_id, kind, created_at) VALUES ('fake:eli', 'fake', 'eli', 'dm', 'x');
  `)
  let n = 0
  const ticket = (sites: Sites, folder: string | null) => {
    const id = `tk-${++n}`
    db.prepare(`INSERT INTO book_entries (entry_id, person_id, kind, what, quote, thread_id, origin, status, created_at) VALUES (?, 'p_o', 'agent-owes', 'w', 'q', 'fake:eli', 'ticket', 'open', 'x')`).run(`b-${id}`)
    db.prepare(`INSERT INTO tickets (ticket_id, class, title, requester_kind, requester_id, thread_id, deliver_person_id, severity, entry_id, idempotency_key, max_rounds, created_at, attach_path)
      VALUES (?, 'task', 't', 'person', 'p_o', 'fake:eli', 'p_o', 'next', ?, ?, 5, 'x', ?)`).run(id, `b-${id}`, `k-${id}`, folder)
    sites.attachTicket(id)
    return id
  }
  return { db, on, ticket }
}

function folder(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'daemon-machine-')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

describe('machines by install id', () => {
  it('a machine row from before 0028 becomes this install\'s, and its repo sites are on it', () => {
    const { db, on } = setup()
    db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at) VALUES ('s_old', 'machine', 'machine', NULL, 1, 'x')").run()
    db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at) VALUES ('s_repo', 'web', 'repo', 'C:\\\\web', 1, 'x')").run()
    const { sites } = on('install-laptop')
    const machine = sites.machine()
    expect(machine).toMatchObject({ siteId: 's_old', name: 'machine', installId: 'install-laptop', platform: process.platform })
    expect(sites.byName('web')).toMatchObject({ machineId: 's_old' })
    expect(sites.isLocal(sites.byName('web')!)).toBe(true)
  })

  it('after a move the old machine stays itself: its Tickets run there, new folderless ones run on the brain', () => {
    const { db, on, ticket } = setup()
    const laptop = on('install-laptop')
    const work = folder()
    const before = ticket(laptop.sites, work)
    expect(laptop.sites.execSite(before).name).toBe('machine')

    const vps = on('install-vps')
    const own = vps.sites.machine()
    expect(own.name).toBe('machine-' + 'install-vps'.slice(-4))
    expect(own.installId).toBe('install-vps')
    const old = vps.sites.byName('machine')!
    expect(vps.sites.isLocal(old)).toBe(false)
    expect(vps.sites.execSite(before).siteId).toBe(old.siteId)
    // A Ticket from before 0028 has no exec site: its repo site's machine decides, not the new brain.
    db.prepare('UPDATE tickets SET exec_site_id = NULL WHERE ticket_id = ?').run(before)
    expect(vps.sites.execSite(before).siteId).toBe(old.siteId)
    const after = ticket(vps.sites, null)
    expect(vps.sites.execSite(after).siteId).toBe(own.siteId)
  })

  it('a rule scoped to the laptop\'s machine follows it through a rename and stays off the brain\'s Tickets', () => {
    const { on, ticket } = setup()
    const laptop = on('install-laptop')
    laptop.sites.machine()
    laptop.rules.create({ text: 'Use pnpm here, never npm.', surface: 'work', scope: { sites: ['machine'] }, source: 'teach', cardId: null })
    const work = folder()
    const laptopTicket = ticket(laptop.sites, work)

    const vps = on('install-vps')
    vps.sites.remoteMachine('install-laptop', 'laptop', 'win32')
    const vpsTicket = ticket(vps.sites, null)
    expect(vps.briefs.for(laptopTicket, 'leg-1', 'worker').text).toContain('Use pnpm here')
    expect(vps.briefs.for(vpsTicket, 'leg-1', 'worker').text).not.toContain('Use pnpm here')
  })

  it('a folder on another machine is measured there: a layout job for its hands, the facts applied from the answer', () => {
    const { db, on } = setup()
    const vps = on('install-vps')
    const laptop = vps.sites.remoteMachine('install-laptop', 'laptop', 'win32')
    db.prepare("INSERT INTO sites (site_id, name, kind, path, adopted, created_at, machine_id) VALUES ('s_web', 'web', 'repo', ?, 1, 'x', ?)").run('C:\\web', laptop.siteId)
    const web = vps.sites.byName('web')!
    vps.sites.measure(web)
    vps.sites.measure(web)
    const jobs = vps.sites.claimProbes(4)
    expect(jobs).toEqual([{ jobId: expect.any(String), site: 'laptop', kind: 'layout', path: 'C:\\web' }])
    vps.sites.completeProbe(jobs[0]!.jobId, {
      layout: { layout: { vcs: 'git', packageManager: 'pnpm', workspace: false, languages: ['TypeScript'] }, declared: [{ purpose: 'test', line: 'pnpm run test' }], manifestHash: 'a'.repeat(64) },
    })
    expect(vps.sites.facts.get(web.siteId, 'layout', 'layout')?.value).toMatchObject({ packageManager: 'pnpm' })
    expect(vps.sites.facts.get(web.siteId, 'command', 'pnpm run test')?.source).toBe('declared')
  })

  it('command lines are composed for the site machine\'s shell, not the composing process\'s', () => {
    const git = { kind: 'git', check: 'uncommitted-age' } as const
    expect(handsCommand(git, null, 'win32')).toContain('[math]::Floor')
    expect(handsCommand(git, null, 'linux')).toContain('$(date +%s)')
  })
})

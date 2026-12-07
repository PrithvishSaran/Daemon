import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { type OutboxDraft, SITE_NAME } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'
import { checkAttach } from '../tickets/attach.ts'
import { fit } from '../tickets/legs.ts'
import type { StandingAnswers } from '../tickets/standing.ts'
import type { FileProposals } from '../watches/proposals.ts'
import { type StarterFile, starterFor } from '../watches/starter.ts'
import { measureEndpoints } from '@daemon/site-probes'
import type { SiteRow, Sites } from './sites.ts'

/**
 * Adoption: a folder becomes a site the owner set daemon up for, in one short
 * exchange with no model. The kernel registers and measures it and sends one message with the site
 * sheet and the folder-mode question; the answer is a standing answer; the reply to it offers the
 * starter watches that fit what was measured. Not built: "Find the commands" (a `quick` Ticket).
 */

export class AdoptRefused extends Error {}

export class Adoption {
  private readonly deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, sites: Sites, standing: StandingAnswers, proposals: FileProposals
    forbidden: readonly string[], send: (draft: OutboxDraft) => { itemId: string }
    /** Whether the GitHub platform is connected: the `ci` starter watch reads checks with its token. */
    githubConnected?: () => boolean
  }

  constructor(deps: Adoption['deps']) {
    this.deps = deps
  }

  /** `/adopt <folder> [as <name>]`, or `site_adopt` on the owner's Desk. */
  adopt(input: { folder: string, name?: string, threadId: string, key: string }): SiteRow {
    const { sites, db, policy } = this.deps
    const checked = checkAttach(input.folder, policy.current().policy.tickets.attachRoots, this.deps.forbidden)
    if ('refused' in checked) throw new AdoptRefused(checked.refused)
    let site = sites.forFolder(checked.path)
    if (input.name !== undefined && input.name !== site.name) {
      if (!SITE_NAME.test(input.name) || input.name === 'machine') throw new AdoptRefused(`"${input.name}" is not a site name (lower-case letters, digits, dashes)`)
      if (sites.byName(input.name) !== null) throw new AdoptRefused(`a site named ${input.name} already exists`)
      db.prepare('UPDATE sites SET name = ? WHERE site_id = ?').run(input.name, site.siteId)
    }
    db.prepare('UPDATE sites SET adopted = 1, retired_at = NULL WHERE site_id = ?').run(site.siteId)
    site = sites.byId(site.siteId)!
    sites.measure(site)
    this.deps.ledger.append({ kind: 'site.adopted', actor: 'owner', subject: site.siteId, data: { name: site.name, path: site.path } })
    const facts = sites.facts.live(site.siteId)
    const layout = facts.find(f => f.kind === 'layout')?.value as { vcs: string | null, packageManager: string | null, languages: string[] } | undefined
    const commands = facts.filter(f => f.kind === 'command').map(f => `${String(f.value.purpose)} \`${f.key}\``)
    this.deps.send({
      threadId: input.threadId, purpose: 'result', idempotencyKey: input.key,
      text: [
        `Site ${site.name}: ${site.path}.`,
        `Measured: ${[layout?.vcs, layout?.packageManager, ...layout?.languages ?? []].filter(Boolean).join(', ') || 'no manifest'}.`,
        ...commands.length > 0 ? [`Commands: ${commands.slice(0, 6).join(', ')}.`] : [],
        'How should work in it run from now on?',
      ].join('\n'),
      buttons: [
        { id: `ad:${site.siteId}:direct`, label: 'Work in it directly' }, { id: `ad:${site.siteId}:copy`, label: 'On a copy' }, { id: `ad:${site.siteId}:ask`, label: 'Ask each time' },
      ],
    })
    return site
  }

  /**
   * `/adopt laptop:daemon`: a folder another machine offered. It is measured there; the
   * card offers "Work in it directly" only when the folder was offered with write access.
   */
  adoptRemote(input: { site: SiteRow, name?: string, threadId: string, key: string }): SiteRow {
    const { sites, db } = this.deps
    let site = input.site
    if (input.name !== undefined && input.name !== site.name) {
      if (!SITE_NAME.test(input.name) || input.name === 'machine') throw new AdoptRefused(`"${input.name}" is not a site name`)
      sites.rename(site, input.name)
    }
    db.prepare('UPDATE sites SET adopted = 1, retired_at = NULL WHERE site_id = ?').run(site.siteId)
    site = sites.byId(site.siteId)!
    sites.measure(site)
    const machine = sites.machineOf(site)
    this.deps.ledger.append({ kind: 'site.adopted', actor: 'owner', subject: site.siteId, data: { name: site.name, path: site.path, machine: machine.name, access: site.access } })
    this.deps.send({
      threadId: input.threadId, purpose: 'result', idempotencyKey: input.key,
      text: [
        `Site ${site.name}: ${site.path} on ${machine.name}${site.access === 'write' ? '' : ' (offered read-only: work runs on a copy there)'}.`,
        `It is measured on ${machine.name}; field notes arrive with the next probe.`,
        'How should work in it run from now on?',
      ].join('\n'),
      buttons: [
        ...site.access === 'write' ? [{ id: `ad:${site.siteId}:direct`, label: 'Work in it directly' }] : [], { id: `ad:${site.siteId}:copy`, label: 'On a copy' }, { id: `ad:${site.siteId}:ask`, label: 'Ask each time' },
      ],
    })
    return site
  }

  /** The folder-mode and starter-pack presses (`ad:` and `st:`); null when the press is not about adoption. */
  press(args: string, senderClass: string, actor: string, threadId: string): string | 'ignored' | null {
    const m = /^(ad|st):(s_[a-z2-7]{10}):(direct|copy|ask|on|off)$/.exec(args)
    if (!m) return null
    if (senderClass !== 'owner') {
      this.deps.ledger.append({ kind: 'site.refused', actor, subject: m[2]!, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    const site = this.deps.sites.byId(m[2]!)
    if (site === null) return 'ignored'
    if (m[1] === 'st') return this.starter(site, m[3] === 'on')
    if (m[3] === 'direct' && !this.deps.sites.isLocal(site) && site.access !== 'write') return 'That folder is offered read-only; work there runs on a copy.'
    if (m[3] !== 'ask') this.deps.standing.store(site.name, m[3] as 'direct' | 'copy', actor)
    const starter = this.offerable(site)
    const mode = m[3] === 'ask' ? 'I will ask each time.' : `Work in ${site.name} runs ${m[3] === 'direct' ? 'in the folder directly' : 'on a copy'}.`
    if (starter.length === 0) return mode
    const lines: string[] = []
    for (const f of starter) {
      const { summary } = this.deps.proposals.store({ kind: f.kind, text: f.text, threadId, origin: 'starter' })
      if (f.kind === 'watch') lines.push(starterLine(f, summary))
    }
    // One short line per watch (its routine named on it), cut to the cap: the files hold the rest.
    this.deps.send({
      threadId, purpose: 'result', idempotencyKey: `starter:${site.siteId}:${Date.now()}`,
      text: fit([mode, 'Watches that fit this site (checked by code, no quota while healthy):', ...lines].join('\n'), this.deps.policy.current().policy.gateway.wordCaps.result),
      buttons: [{ id: `st:${site.siteId}:on`, label: 'Turn on' }, { id: `st:${site.siteId}:off`, label: 'Not now' }],
    })
    // The starter card is the reply.
    return ''
  }

  /** The starter files that fit the site and are not on a card, applied, or already a file. */
  offerable(site: SiteRow): StarterFile[] {
    // A remote folder's files are not read here: its starter pack has no ci, cert or up.
    const endpoints = site.path === null || !this.deps.sites.isLocal(site) ? { github: null, url: null } : measureEndpoints(site.path)
    return starterFor(site.name, this.deps.sites.facts.live(site.siteId), { endpoints, githubConnected: this.deps.githubConnected?.() ?? false })
      .filter(f => !existsSync(join(this.deps.proposals.dir(f.kind), `${f.id}.md`))
        && !this.deps.db.prepare("SELECT 1 FROM file_proposals WHERE kind = ? AND file_id = ? AND state IN ('proposed', 'applied')").get(f.kind, f.id))
  }

  /** `/sites`. */
  list(): string {
    const rows = this.deps.db.prepare("SELECT site_id, name, path, adopted FROM sites WHERE kind = 'repo' AND retired_at IS NULL ORDER BY name").all()
    if (rows.length === 0) return 'No sites yet. /adopt <folder> sets one up.'
    return ['Sites:', ...rows.map((r) => {
      const facts = Number(this.deps.db.prepare("SELECT COUNT(*) AS n FROM site_facts WHERE site_id = ? AND status = 'active'").get(String(r.site_id))!.n)
      const watches = this.deps.db.prepare("SELECT COUNT(*) AS n FROM watches WHERE enabled = 1 AND json_extract(spec, '$.site') = ?").get(String(r.name))!.n
      const open = this.deps.db.prepare("SELECT COUNT(*) AS n FROM incidents i JOIN watches w ON w.watch_id = i.watch_id WHERE i.closed_at IS NULL AND json_extract(w.spec, '$.site') = ?").get(String(r.name))!.n
      return `- ${String(r.name)}${Number(r.adopted) === 1 ? '' : ' (not adopted)'}: ${String(r.path)}; ${facts} field notes, ${String(watches)} watches, ${String(open)} open incidents`
    })].join('\n')
  }

  /** `/site remove NAME`: facts retired, its watches switched off; Tickets keep their history. */
  remove(name: string): string {
    const site = this.deps.sites.byName(name)
    if (site === null || site.kind !== 'repo') return `No site ${name}. /sites lists them.`
    const at = new Date().toISOString()
    this.deps.db.prepare("UPDATE site_facts SET status = 'retired', retired_at = ? WHERE site_id = ? AND status = 'active'").run(at, site.siteId)
    this.deps.db.prepare("UPDATE watches SET switched_off = 1 WHERE json_extract(spec, '$.site') = ?").run(name)
    this.deps.db.prepare('UPDATE sites SET retired_at = ?, adopted = 0 WHERE site_id = ?').run(at, site.siteId)
    this.deps.ledger.append({ kind: 'site.removed', actor: 'owner', subject: site.siteId, data: { name } })
    return `Removed ${name}: its field notes are retired and its watches are off.`
  }

  private starter(site: SiteRow, on: boolean): string {
    const rows = this.deps.db.prepare("SELECT proposal_id, file_id FROM file_proposals WHERE origin = 'starter' AND state = 'proposed' AND file_id LIKE ?").all(`${site.name}-%`)
    if (rows.length === 0) return 'Nothing is waiting for this site.'
    if (!on) {
      for (const r of rows) this.deps.proposals.discard(String(r.proposal_id))
      return 'Not now. Ask me any time to watch something.'
    }
    for (const r of rows) this.deps.proposals.apply(String(r.proposal_id))
    return `Turned on: ${rows.map(r => String(r.file_id)).join(', ')}. /watches lists them.`
  }
}

/** `- daemon-suite: Runs `pnpm run check` in daemon every day at 07:00; if it fails, daemon-fix-red-suite.` */
function starterLine(file: StarterFile, summary: string): string {
  const what = summary.split('. ')[0]!.replace(/\.$/, '')
  const then = /^then: \{ routine: ([a-z0-9-]+)/m.exec(file.text)?.[1]
  return `- ${file.id}: ${what}${then === undefined ? '' : `; if it fails, ${then}`}.`
}

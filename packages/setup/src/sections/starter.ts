import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openReadOnly } from '@daemon/core'
import { Facts, ProposalRefused, type StarterFile, checkFile, loadGatewayConfig, measureEndpoints, readCredential, starterFor } from '@daemon/kernel/service'
import type { SetupContext } from '../context.ts'
import type { Prompter } from '../terminal.ts'

/**
 * Starter services: pick an adopted site and turn on its starter watches from the
 * terminal. The same pack the kernel offers at adoption, checked by the same compiler and danger
 * scan, written as the owner's own files (`watches/`, `routines/`); the kernel compiles them within
 * seconds. `os.db` is read only.
 */

interface AdoptedSite { readonly siteId: string, readonly name: string, readonly path: string }

export async function starterServices(ctx: SetupContext, ui: Prompter): Promise<void> {
  const sites = adoptedSites(ctx)
  if (sites.length === 0) {
    ui.say('No adopted site yet. In chat, send: /adopt <folder> (the folder must be under tickets.attachRoots).')
    return
  }
  const name = await ui.choose('Which site?', sites.map(s => ({ value: s.name, label: `${s.name} (${s.path})` })))
  const site = sites.find(s => s.name === name)!
  const offer = starterOffer(ctx, site)
  if (offer.length === 0) {
    ui.say(`Every starter service that fits ${site.name} is on already.`)
    return
  }
  const watches = offer.filter(f => f.kind === 'watch')
  ui.say(`Starter services that fit ${site.name} (checked by code, no quota while healthy):`)
  for (const f of offer) ui.say(`- ${f.id}: ${f.summary}`)
  const how = await ui.choose('Turn them on?', [{ value: 'all', label: 'All of them' }, { value: 'pick', label: 'Choose one by one' }, { value: 'none', label: 'Not now' }])
  if (how === 'none') return
  const chosen: StarterFile[] = []
  for (const watch of watches) {
    if (how === 'pick' && !await ui.confirm(`Turn on ${watch.id}?`, true)) continue
    const routineId = /^then: \{ routine: ([a-z0-9-]+)/m.exec(watch.text)?.[1]
    const routine = offer.find(f => f.kind === 'routine' && f.id === routineId)
    if (routine !== undefined && (how === 'all' || await ui.confirm(`When it fails, also run ${routine.id} (at most once a week)?`, true))) {
      chosen.push(routine, watch)
    } else {
      chosen.push({ ...watch, text: watch.text.replace(/^then: .*\n/m, '') })
    }
  }
  for (const f of chosen) writeOwnerFile(ctx, f)
  ui.say(chosen.length === 0 ? 'Nothing turned on.' : `Turned on: ${chosen.map(f => f.id).join(', ')}. daemon picks them up within seconds; /watches lists them.`)
}

export function adoptedSites(ctx: SetupContext): AdoptedSite[] {
  if (!existsSync(ctx.paths.dbPath)) return []
  const db = openReadOnly(ctx.paths.dbPath)
  try {
    return db.prepare("SELECT site_id, name, path FROM sites WHERE kind = 'repo' AND adopted = 1 AND retired_at IS NULL AND path IS NOT NULL ORDER BY name").all()
      .map(r => ({ siteId: String(r.site_id), name: String(r.name), path: String(r.path) }))
  } finally {
    db.close()
  }
}

/** What the kernel would offer for the site now, minus files that exist; each with its code-written summary. */
export function starterOffer(ctx: SetupContext, site: AdoptedSite): Array<StarterFile & { summary: string }> {
  const db = openReadOnly(ctx.paths.dbPath)
  let facts
  try {
    facts = new Facts(db, () => new Date()).live(site.siteId)
  } finally {
    db.close()
  }
  const files = starterFor(site.name, facts, { endpoints: measureEndpoints(site.path), githubConnected: githubConnected(ctx) })
  const out: Array<StarterFile & { summary: string }> = []
  for (const f of files) {
    if (existsSync(fileOf(ctx, f))) continue
    try {
      out.push({ ...f, summary: checkFile(f.kind, f.id, f.text, 5) })
    } catch (error) {
      // A starter file that fails the kernel's own check is never written.
      if (!(error instanceof ProposalRefused)) throw error
    }
  }
  return out
}

function githubConnected(ctx: SetupContext): boolean {
  try {
    const config = loadGatewayConfig(ctx.paths)
    return config.github.enabled && readCredential(config.credentialsFile, config.github.tokenRef) !== undefined
  } catch {
    return false
  }
}

function fileOf(ctx: SetupContext, f: StarterFile): string {
  return join(ctx.paths.osHome, f.kind === 'routine' ? 'routines' : 'watches', `${f.id}.md`)
}

/** Written whole, then renamed: the kernel's file watcher never compiles half a file. */
function writeOwnerFile(ctx: SetupContext, f: StarterFile): void {
  const path = fileOf(ctx, f)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(`${path}.tmp`, f.text)
  renameSync(`${path}.tmp`, path)
}

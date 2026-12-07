import { newSiteKey } from '@daemon/link'
import { toSiteName } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { join as joinBrain } from '../src/commands.ts'
import { readSite } from '../src/files.ts'
import { AUDIT_OK, brain, site } from './rig.ts'

/** Machines that name themselves: `/site pair` with no name, the computer's own name on join. */

const codeOf = (reply: string) => /--code (\S+)/.exec(reply)![1]!

describe('machine names', () => {
  it('turns a computer name into a machine name', () => {
    expect(toSiteName('Eli\'s-Laptop.local')).toBe('eli-s-laptop')
    expect(toSiteName('DESKTOP-7F3K2')).toBe('desktop-7f3k2')
    expect(toSiteName('---')).toBeNull()
    expect(toSiteName('a'.repeat(60))).toBe('a'.repeat(40))
  })

  it('/site pair with no name: the computer joins under its own name, made unique, and keeps it when it pairs again', async () => {
    const b = await brain()
    const reply = await b.command('site', 'pair')
    expect(reply).toMatch(/Windows: node site-link\\src\\cli\.ts join .* --code /)
    expect(reply).toMatch(/Linux: node site-link\/src\/cli\.ts join .* --code /)
    expect(reply).toContain('joins under its own computer name')

    const first = await site(b, 'unused', { join: false })
    const lines = await joinBrain(first.paths, { brain: b.address, code: codeOf(reply), name: 'studio' }, async () => AUDIT_OK)
    expect(lines[0]).toMatch(/^Joined as site studio /)
    expect(readSite(first.paths).name).toBe('studio')

    // Another computer with the same name gets a number; a code made with a name keeps that name.
    const second = await site(b, 'unused', { join: false })
    await joinBrain(second.paths, { brain: b.address, code: codeOf(await b.command('site', 'pair')), name: 'studio' }, async () => AUDIT_OK)
    expect(readSite(second.paths).name).toBe('studio-2')
    const third = await site(b, 'unused', { join: false })
    await joinBrain(third.paths, { brain: b.address, code: codeOf(await b.command('site', 'pair as desk')), name: 'studio' }, async () => AUDIT_OK)
    expect(readSite(third.paths).name).toBe('desk')

    // The first computer pairs again with a fresh key: same install, same name, whatever it suggests.
    const enrol = await fetch(`${b.address}/link/enrol`, {
      method: 'POST',
      body: JSON.stringify({ code: codeOf(await b.command('site', 'pair')), publicKey: newSiteKey().publicKey, installId: first.installId, platform: 'linux', name: 'other' }),
    })
    expect(await enrol.json()).toMatchObject({ ok: true, site: 'studio' })
    expect(b.read("SELECT name, platform FROM sites WHERE kind = 'machine' AND install_id IS NOT NULL AND name LIKE 'studio%' ORDER BY name")).toEqual([
      { name: 'studio', platform: 'linux' },
      { name: 'studio-2', platform: process.platform === 'linux' ? 'linux' : 'win32' },
    ])
  })

  it('a computer that suggests nothing usable is named for its platform; /site rename changes a name', async () => {
    const b = await brain()
    const s = await site(b, 'unused', { join: false })
    const res = await fetch(`${b.address}/link/enrol`, {
      method: 'POST',
      body: JSON.stringify({ code: codeOf(await b.command('site', 'pair')), publicKey: newSiteKey().publicKey, installId: s.installId, platform: 'linux', name: '???' }),
    })
    expect(await res.json()).toMatchObject({ ok: true, site: 'linux-pc' })
    expect(await b.command('site', 'rename linux-pc Bad_Name')).toMatch(/not a machine name/)
    expect(await b.command('site', 'rename nowhere box')).toMatch(/No machine nowhere/)
    expect(await b.command('site', 'rename linux-pc box')).toBe('Renamed linux-pc to box. Its folders are now box:<folder>.')
    expect(b.read("SELECT name FROM sites WHERE install_id = ?", s.installId)).toEqual([{ name: 'box' }])
  })
})

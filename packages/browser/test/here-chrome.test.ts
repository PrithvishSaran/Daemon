import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePaths } from '@daemon/contract'
import { type ChromeShare, readAllowed, setChrome } from '@daemon/site-link/chrome'
import { afterEach, describe, expect, it } from 'vitest'
import { computersOf, connectHereChrome } from '../src/site-chrome.ts'

/**
 * daemon installed on the owner's PC (the brain is local): Chrome on that same computer, without a
 * site link, and never a server's own machine by mistake.
 */

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean()
})

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'daemon-here-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

const MACHINES = [
  { name: 'desk-pc', local: true, linked: true, platform: 'win32' },
  { name: 'laptop', local: false, linked: true, platform: 'win32' },
  { name: 'old-box', local: false, linked: false, platform: 'linux' },
]

describe('which computers are the owner\'s', () => {
  it('counts daemon\'s own computer only once Chrome is shared there; a server never shares, so it never counts', () => {
    expect(computersOf(MACHINES, false)).toEqual([{ name: 'laptop', platform: 'win32' }])
    expect(computersOf(MACHINES, true)).toEqual([{ name: 'desk-pc', platform: 'win32', here: true }, { name: 'laptop', platform: 'win32' }])
  })

  it('chrome on works on a brain, whose link folder does not exist yet', () => {
    const paths = resolvePaths({ DAEMON_HOME: dir() })
    expect(readAllowed(paths)).toBeNull()
    setChrome(paths, true)
    expect(readAllowed(paths)).toEqual({ background: false })
    expect(JSON.parse(readFileSync(join(paths.osHome, 'link', 'chrome.json'), 'utf8'))).toMatchObject({ on: true })
  })
})

describe('Chrome on this computer', () => {
  const share = (allowed: ChromeShare['allowed']): ChromeShare => ({ allowed, ownActivePort: join(dir(), 'DevToolsActivePort'), local: { ensure: async () => { throw new Error('no laptop browser here') } } as unknown as ChromeShare['local'] })

  it('keeps the site link\'s rules: not shared is quiet, background work stays out of the owner\'s Chrome, a closed Chrome is said', async () => {
    await expect(connectHereChrome(share(() => null), { which: 'own', caller: 'owner' }, 'desk-pc'))
      .rejects.toMatchObject({ quiet: true, message: expect.stringMatching(/^desk-pc: The owner has not shared Chrome/) })
    await expect(connectHereChrome(share(() => ({ background: false })), { which: 'own', caller: 'worker' }, 'desk-pc'))
      .rejects.toThrow(/Background work may not use the owner's own Chrome/)
    await expect(connectHereChrome(share(() => ({ background: false })), { which: 'own', caller: 'owner' }, 'desk-pc'))
      .rejects.toMatchObject({ quiet: false, message: expect.stringMatching(/not open with remote debugging on/) })
  })
})

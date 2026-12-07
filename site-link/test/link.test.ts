import { readFileSync } from 'node:fs'
import { HandsClient, openSiteChrome } from '@daemon/core'
import { fingerprint, newSiteKey, publicOf } from '@daemon/link'
import { describe, expect, it } from 'vitest'
import { join as joinBrain } from '../src/commands.ts'
import { linkFiles, readSite, updateSite } from '../src/files.ts'
import { AUDIT_OK, brain, eventually, rawClient, site, bothLinked } from './rig.ts'

const remoteHands = (b: Awaited<ReturnType<typeof brain>>, name: string) => ({ pipeName: b.paths.sitesPipeName, keyFile: b.paths.rpcKeyFile, site: name })

describe('the link (tests 1, 3, 4, 19)', () => {
  it('test 1: an install with no install.yaml opens no listener', async () => {
    const b = await brain({ link: false })
    expect(b.kernel.link).toBeNull()
  })

  it('test 3: pairing binds exactly the presented key; the owner gets one message with the fingerprint the tool printed', async () => {
    const b = await brain()
    const before = b.adapter.sent.length
    const s = await site(b, 'laptop')
    const print = fingerprint(publicOf(readFileSync(linkFiles(s.paths).key, 'utf8')))
    expect(s.joinLines[0]).toContain(`key ${print}`)
    await eventually(() => b.adapter.sent.some(m => m.text.includes('Site laptop joined')))
    const joined = b.adapter.sent.slice(before).filter(m => m.text.includes('joined'))
    expect(joined.map(m => m.text)).toEqual([`Site laptop joined (key ${print}). Not you? /site revoke laptop`])
    expect(b.read('SELECT fingerprint FROM site_keys')).toEqual([{ fingerprint: print }])
    expect(readSite(s.paths)).toMatchObject({ name: 'laptop', epochSeen: 1 })
  })

  it('a used, a wrong and a guessed code bind nothing; five wrong tries kill a code', async () => {
    const b = await brain()
    const s = await site(b, 'laptop')
    const reuse = await b.command('site', 'pair as desk')
    const code = /--code (\S+)/.exec(reuse)![1]!
    const enrol = (c: string) => fetch(`${b.address}/link/enrol`, { method: 'POST', body: JSON.stringify({ code: c, publicKey: newSiteKey().publicKey, installId: '0193bbbb-0000-7000-8000-000000000001', platform: 'win32' }) })
    for (let i = 0; i < 5; i++) expect((await enrol('ZZZZ-ZZZZ')).status).toBe(403)
    expect((await enrol(code)).status).toBe(403)
    expect(b.read("SELECT 1 FROM sites WHERE name = 'desk'")).toHaveLength(0)
    await expect(joinBrain(s.paths, { brain: b.address, code }, async () => AUDIT_OK)).rejects.toThrow(/already site laptop/)
    expect((await fetch(`${b.address}/anything`)).status).toBe(404)
  })

  it('a caller that drops mid-way through an enrol body leaves the kernel up (the hub faces the internet)', async () => {
    const b = await brain()
    const { hostname, port } = new URL(b.address)
    const net = await import('node:net')
    await new Promise<void>((resolve) => {
      const socket = net.connect(Number(port), hostname, () => {
        socket.write('POST /link/enrol HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 400\r\n\r\n{"code":')
        setTimeout(() => { socket.destroy(); resolve() }, 100)
      })
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect((await fetch(`${b.address}/anything`)).status).toBe(404)
  })

  it('test 4: the brain reaches the site\'s hands through the sites pipe; the site reaches only broker, baton and proxy', async () => {
    const b = await brain()
    const s = await site(b)
    const link = await s.start()
    await bothLinked(b, link)
    const hands = await HandsClient.connect(remoteHands(b, 'laptop'))
    expect(await hands.list()).toEqual([])
    // The site answers only for folders it offered: this one offered none.
    await expect(hands.measure('disk', s.paths.osHome)).rejects.toThrow(/not-offered/)
    hands.close()
    await expect(HandsClient.connect(remoteHands(b, 'nowhere'))).rejects.toThrow(/site-offline: no remote machine nowhere/)

    // A hand-driven client with a key of its own: streams to anything but the three targets are reset.
    const intruder = await site(b, 'desk')
    const keyPem = readFileSync(linkFiles(intruder.paths).key, 'utf8')
    const raw = await rawClient(b.address, { keyPem, publicKey: publicOf(keyPem), deployment: readSite(intruder.paths).deployment, epochSeen: 1, installId: intruder.installId })
    await eventually(() => raw.messages.some(m => m.type === 'welcome'))
    await new Promise(resolve => setTimeout(resolve, 100))
    for (const target of ['rpc', 'panel', 'hands']) {
      const stream = raw.mux.open(target)
      await new Promise(resolve => stream.once('close', resolve))
    }
    // The baton through the link still demands a leg bearer.
    const baton = raw.mux.open('baton')
    const answer = await new Promise<string>((resolve) => {
      let text = ''
      baton.on('data', (c: Buffer) => { text += c.toString() })
      baton.once('close', () => resolve(text))
      baton.write('POST /baton/read HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}')
    })
    expect(answer).toMatch(/^HTTP\/1\.1 401/)
    raw.ws.close()
  })

  it('a chrome stream reaches the site through the sites pipe, which answers for its own Chrome', async () => {
    const b = await brain()
    const s = await site(b)
    const link = await s.start()
    await bothLinked(b, link)
    const socket = await openSiteChrome(remoteHands(b, 'laptop'))
    const header = await new Promise<string>((resolve) => {
      let text = ''
      socket.on('data', (c: Buffer) => { text += c.toString() })
      socket.once('close', () => resolve(text))
      socket.write('{"which":"own","caller":"owner"}\n')
      socket.resume()
    })
    // This site never ran `chrome on`.
    expect(JSON.parse(header).refused).toMatch(/not shared Chrome/)
    await expect(openSiteChrome(remoteHands(b, 'nowhere'))).rejects.toThrow(/no remote machine nowhere/)
  })

  it('no signature, a revoked key and another deployment are refused before any stream', async () => {
    const b = await brain()
    const s = await site(b)
    const keyPem = readFileSync(linkFiles(s.paths).key, 'utf8')
    const base = { keyPem, publicKey: publicOf(keyPem), deployment: readSite(s.paths).deployment, epochSeen: 1, installId: s.installId }
    const unsigned = await rawClient(b.address, { ...base, sign: false })
    await unsigned.closed
    expect(unsigned.messages.at(-1)).toMatchObject({ type: 'refused', code: 'signature' })
    const elsewhere = await rawClient(b.address, { ...base, deployment: 'another' })
    await elsewhere.closed
    expect(elsewhere.messages.at(-1)).toMatchObject({ type: 'refused', code: 'deployment' })
    expect(await b.command('site', 'revoke laptop')).toMatch(/Revoked laptop \(1 key\)/)
    const revoked = await rawClient(b.address, base)
    await revoked.closed
    expect(revoked.messages.at(-1)).toMatchObject({ type: 'refused', code: 'key' })
    expect(b.read('SELECT 1 FROM site_links')).toHaveLength(0)
  })

  it('test 19: a site one version behind is refused with both versions named, and /sites says so', async () => {
    const b = await brain()
    const s = await site(b)
    const keyPem = readFileSync(linkFiles(s.paths).key, 'utf8')
    const old = await rawClient(b.address, { keyPem, publicKey: publicOf(keyPem), deployment: readSite(s.paths).deployment, epochSeen: 1, installId: s.installId, contract: 0 })
    await old.closed
    expect(old.messages.at(-1)).toMatchObject({ type: 'refused', code: 'version', message: 'the site speaks link version 0 and the brain 1: update the site' })
    expect(await b.command('sites', '')).toMatch(/- laptop: paired, never linked yet/)
  })

  it('a live site shows on /sites; revoking it closes the link and the site link stops dialling fast', async () => {
    const b = await brain()
    const s = await site(b)
    const link = await s.start()
    await bothLinked(b, link)
    expect(await b.command('sites', '')).toMatch(/- laptop: linked; link v1, audit ok, 0 folders offered/)
    await b.command('site', 'revoke laptop')
    await eventually(() => s.statuses.some(x => x.startsWith('waiting: refused: pair again')))
    expect(link.linked).toBe(false)
  })

  it('one key, one link: a second connection with a linked key closes both, suspends the site and alerts once', async () => {
    const b = await brain()
    const s = await site(b)
    const link = await s.start()
    await bothLinked(b, link)
    const keyPem = readFileSync(linkFiles(s.paths).key, 'utf8')
    const copy = await rawClient(b.address, { keyPem, publicKey: publicOf(keyPem), deployment: readSite(s.paths).deployment, epochSeen: 1, installId: s.installId })
    await copy.closed
    expect(copy.messages.at(-1)).toMatchObject({ type: 'refused', code: 'duplicate' })
    await eventually(() => !link.linked)
    expect(b.read("SELECT reason FROM site_keys")).toEqual([{ reason: 'duplicate connection' }])
    await eventually(() => b.adapter.sent.some(m => m.text.startsWith('Two machines connected as laptop')))
  })

  it('a reconnect while the old link is half-open replaces it: the silent twin is dropped, the key stays, no alert', async () => {
    const b = await brain()
    const s = await site(b)
    const keyPem = readFileSync(linkFiles(s.paths).key, 'utf8')
    // The old link: authenticated and linked, then silent, like a laptop that lost its network.
    const stale = await rawClient(b.address, { keyPem, publicKey: publicOf(keyPem), deployment: readSite(s.paths).deployment, epochSeen: 1, installId: s.installId })
    await eventually(() => b.read('SELECT 1 FROM site_links').length === 1)
    const link = await s.start()
    await bothLinked(b, link)
    await stale.closed
    expect(b.read('SELECT revoked_at FROM site_keys')).toEqual([{ revoked_at: null }])
    expect(b.read('SELECT reason FROM site_links ORDER BY opened_at')).toEqual([{ reason: 'replaced by a reconnect with the same key' }, { reason: null }])
    expect(b.adapter.sent.some(m => m.text.startsWith('Two machines connected'))).toBe(false)
  })

  it('daemon site rotate: the new key goes over the live link; its first connection revokes the old one', async () => {
    const b = await brain()
    const s = await site(b)
    const link = await s.start()
    await bothLinked(b, link)
    const { rotate } = await import('../src/commands.ts')
    rotate(s.paths)
    await eventually(() => b.read("SELECT 1 FROM site_keys WHERE reason = 'rotated'").length === 1, 10_000)
    await bothLinked(b, link)
    expect(b.read('SELECT 1 FROM site_keys WHERE revoked_at IS NULL')).toHaveLength(1)
  })

  it('a site whose audit fails links but lends no hands', async () => {
    const b = await brain()
    const s = await site(b)
    const link = await s.start({ installed: false, ok: false, detail: 'not installed' })
    await bothLinked(b, link)
    const hands = await HandsClient.connect(remoteHands(b, 'laptop')).catch((e: unknown) => e)
    // The stream is reset by the site before the hands handshake completes.
    if (hands instanceof HandsClient) {
      await expect(hands.list()).rejects.toThrow()
      hands.close()
    } else {
      expect(String(hands)).toMatch(/closed|refused|handshake/)
    }
    expect(await b.command('sites', '')).toMatch(/audit failing \(not installed\)/)
  })

  it('a site that has seen a newer brain makes this one seal itself; a site refuses a brain older than it has seen', async () => {
    const b = await brain()
    const s = await site(b)
    const keyPem = readFileSync(linkFiles(s.paths).key, 'utf8')
    const newer = await rawClient(b.address, { keyPem, publicKey: publicOf(keyPem), deployment: readSite(s.paths).deployment, epochSeen: 5, installId: s.installId })
    await newer.closed
    expect(newer.messages.at(-1)).toMatchObject({ type: 'refused', code: 'epoch' })
    await eventually(() => b.read('SELECT 1 FROM deployment WHERE sealed_for_epoch = 5').length === 1)
    expect(b.kernel.gateway.paused).toBe(true)

    const b2 = await brain()
    const s2 = await site(b2)
    updateSite(s2.paths, x => ({ ...x, epochSeen: 3 }))
    const link = await s2.start()
    await eventually(() => s2.statuses.some(x => x.startsWith('waiting: refused')))
    expect(link.linked).toBe(false)
    expect(b2.read('SELECT 1 FROM site_links')).toHaveLength(0)
  })
})

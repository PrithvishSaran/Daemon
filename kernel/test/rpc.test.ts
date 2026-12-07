import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { encodeFrame, newKey, newNonce } from '@daemon/contract'
import { KernelClient, KernelError, TriggerFeed } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { loadMigrations } from '../src/db/migrate.ts'
import { type RunningKernel, startKernel } from '../src/kernel.ts'
import { DEFAULT_POLICY } from '../src/policy/defaults.ts'
import { tempHome } from './helpers.ts'

const running: RunningKernel[] = []
afterEach(async () => {
  for (const k of running.splice(0)) await k.stop()
})

async function bootKernel(): Promise<RunningKernel> {
  const kernel = await startKernel({ paths: tempHome(), tickMs: 200 })
  running.push(kernel)
  return kernel
}

describe('kernel RPC', () => {
  it('serves health, ledger and policy to an authenticated client', async () => {
    const kernel = await bootKernel()
    const client = await KernelClient.connectTo(kernel.paths)
    const health = await client.call('health', {})
    expect(health).toMatchObject({ ok: true, storageWritable: true, schemaVersion: loadMigrations().length, pid: process.pid })
    const entry = await client.call('ledger.append', { kind: 'test.event', actor: 'test' })
    expect(entry.seq).toBeGreaterThan(0)
    expect((await client.call('policy.current', {})).revision).toBe(1)
    expect(await client.call('policy.propose', { policy: DEFAULT_POLICY, author: 'owner', reason: 'test' })).toEqual({ revision: 2 })
    client.close()
  })

  it('rejects invalid params and unknown methods without dropping the connection', async () => {
    const kernel = await bootKernel()
    const client = await KernelClient.connectTo(kernel.paths)
    await expect(client.call('ledger.append', { kind: 'Not Valid', actor: '' })).rejects.toMatchObject({ code: 'invalid-params' })
    await expect(client.call('nope' as 'health', {})).rejects.toBeInstanceOf(KernelError)
    expect((await client.call('health', {})).ok).toBe(true)
    client.close()
  })

  it('a client outlives a kernel restart: calls fail while it is down, then reach the new one, after the hooks', async () => {
    const first = await bootKernel()
    const client = await KernelClient.connectTo(first.paths)
    const order: string[] = []
    client.onReconnect(async () => {
      // A hook may call the new kernel itself.
      order.push(`hook ${(await client.call('health', {})).ok}`)
    })
    await running.pop()!.stop()
    await expect(client.call('health', {})).rejects.toThrow(/kernel connection closed/)
    expect(order).toEqual([])

    running.push(await startKernel({ paths: first.paths, tickMs: 200 }))
    const calls = await Promise.all([client.call('health', {}), client.call('policy.current', {})])
    order.push('calls')
    expect(calls[0].ok).toBe(true)
    expect(order).toEqual(['hook true', 'calls'])

    client.close()
    await expect.poll(() => client.call('health', {}).then(() => 'answered', (e: Error) => e.message)).toMatch(/kernel connection closed/)
  })

  it('a kernel lost again while the hooks run does not hang the client', async () => {
    const first = await bootKernel()
    const client = await KernelClient.connectTo(first.paths)
    let dropped = false
    client.onReconnect(async () => {
      await client.call('health', {})
      if (dropped) return
      dropped = true
      await running.pop()!.stop()
      await client.call('health', {}).catch(() => {})
      // The client knows the connection is gone now; this call must not wait for the reconnect it is part of.
      await client.call('health', {})
    })
    await running.pop()!.stop()
    await expect(client.call('health', {})).rejects.toThrow(/kernel connection closed/)
    running.push(await startKernel({ paths: first.paths, tickMs: 200 }))
    await expect(client.call('health', {})).rejects.toThrow(/kernel connection closed/)
    running.push(await startKernel({ paths: first.paths, tickMs: 200 }))
    expect((await client.call('health', {})).ok).toBe(true)
    client.close()
  })

  it('a host keeps receiving messages after the kernel restarts under it', async () => {
    const before = new FakeAdapter()
    const paths = tempHome()
    mkdirSync(paths.osHome, { recursive: true })
    writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
    const first = await startKernel({ paths, adapters: [before], tickMs: 30 })
    running.push(first)
    const client = await KernelClient.connectTo(first.paths)
    const got: string[] = []
    const feed = new TriggerFeed(client, async (t) => { got.push(t.text) }, { pollMs: 50 })
    feed.start()
    before.receive({ from: 'eli', text: 'before' }, 'm1')
    await expect.poll(() => got).toEqual(['before'])

    await running.pop()!.stop()
    const after = new FakeAdapter()
    running.push(await startKernel({ paths: first.paths, adapters: [after], tickMs: 30 }))
    after.receive({ from: 'eli', text: 'after' }, 'm2')
    await expect.poll(() => got, { timeout: 8000 }).toEqual(['before', 'after'])
    feed.stop()
    client.close()
  }, 20_000)

  it('a worker started before a kernel restart still reaches the baton and the egress proxy at the URLs it was given', async () => {
    const first = await bootKernel()
    const client = await KernelClient.connectTo(first.paths)
    const { batonUrl, proxyUrl } = await client.call('hands.endpoints', {})
    await running.pop()!.stop()
    // As in production, the client sees the old kernel go before a new one starts (the supervisor waits 5 s).
    await expect(client.call('health', {})).rejects.toThrow(/kernel connection closed/)
    running.push(await startKernel({ paths: first.paths, tickMs: 200 }))
    // No bearer: the baton answers 401, which a closed port never does.
    expect((await fetch(`${batonUrl}/read`, { method: 'POST' })).status).toBe(401)
    expect(await connects(Number(new URL(proxyUrl).port))).toBe(true)
    expect(await client.call('hands.endpoints', {})).toEqual({ batonUrl, proxyUrl })
    client.close()
  })

  it('a remembered port another process holds gives way to a free one', async () => {
    const first = await bootKernel()
    const client = await KernelClient.connectTo(first.paths)
    const { batonUrl } = await client.call('hands.endpoints', {})
    await running.pop()!.stop()
    await expect(client.call('health', {})).rejects.toThrow(/kernel connection closed/)
    const squatter = net.createServer()
    await new Promise<void>(resolve => squatter.listen(Number(new URL(batonUrl).port), '127.0.0.1', resolve))
    try {
      running.push(await startKernel({ paths: first.paths, tickMs: 200 }))
      const now = await client.call('hands.endpoints', {})
      expect(now.batonUrl).not.toBe(batonUrl)
      expect((await fetch(`${now.batonUrl}/read`, { method: 'POST' })).status).toBe(401)
    } finally {
      squatter.close()
      client.close()
    }
  })

  it('is a singleton per home: a second kernel cannot bind the pipe', async () => {
    const kernel = await bootKernel()
    await expect(startKernel({ paths: kernel.paths })).rejects.toThrow(/EADDRINUSE|EACCES/)
  })

  it('refuses a client with the wrong key: the client sees the server fail to prove it', async () => {
    const kernel = await bootKernel()
    await expect(KernelClient.connect(kernel.paths.pipeName, newKey())).rejects.toThrow(/failed to prove/)
  })

  it('drops a connection that skips the handshake or sends a bad proof', async () => {
    const kernel = await bootKernel()
    expect(await rawExchange(kernel.paths.pipeName, [encodeFrame({ id: 1, method: 'health', params: {} })])).toBe('closed')
    expect(await rawExchange(kernel.paths.pipeName, [
      encodeFrame({ type: 'hello', nonce: newNonce() }),
      encodeFrame({ type: 'auth', proof: 'ab'.repeat(32) }),
    ])).toBe('closed')
  })

  it.runIf(process.platform === 'win32')('pipe DACL: only the owner, SYSTEM and Administrators may write', async () => {
    const kernel = await bootKernel()
    const shortName = kernel.paths.pipeName.split('\\').at(-1)!
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const out = execFileSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'fixtures', 'pipe-acl.ps1'), '-Name', shortName], { encoding: 'utf8' })
    const rules = out.trim().split(/\r?\n/).map((line) => {
      const [sid, rights, type] = line.split('|')
      return { sid: sid!, rights: rights!.split(', '), type: type! }
    })
    const ownerSid = execFileSync(powershell, ['-NoProfile', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).trim()
    const mayWrite = new Set([ownerSid, 'S-1-5-18' /* SYSTEM */, 'S-1-5-32-544' /* Administrators */])
    const readOnlyRights = new Set(['Read', 'ReadData', 'ReadAttributes', 'ReadExtendedAttributes', 'ReadPermissions', 'Synchronize'])
    const writers = rules.filter(r => r.type === 'Allow' && !r.rights.every(right => readOnlyRights.has(right)))
    expect(rules.length).toBeGreaterThan(0)
    expect(writers.map(r => r.sid).filter(sid => !mayWrite.has(sid))).toEqual([])
  })
})

/** Writes raw frames, then reports whether the server closed the connection. */
function rawExchange(pipeName: string, frames: string[]): Promise<'closed' | 'open'> {
  return new Promise((resolve) => {
    const socket = net.connect(pipeName, () => frames.forEach(f => socket.write(f)))
    socket.on('error', () => {})
    socket.on('close', () => resolve('closed'))
    socket.resume()
    setTimeout(() => {
      resolve('open')
      socket.destroy()
    }, 2000)
  })
}

/** Whether a TCP connection to loopback `port` is accepted. */
function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })
}

describe('a clock listener that throws', () => {
  it('leaves the kernel up, healthy and recorded in the ledger once an hour, not once a tick', async () => {
    const paths = tempHome()
    const kernel = await startKernel({ paths, tickMs: 30 })
    running.push(kernel)
    kernel.clock.onTick(() => { throw new Error('digest has 400 words; the cap is 250') })
    await new Promise(resolve => setTimeout(resolve, 300))
    const client = await KernelClient.connectTo(paths)
    expect((await client.call('health', {})).ok).toBe(true)
    const ro = new DatabaseSync(paths.dbPath, { readOnly: true })
    try {
      expect(ro.prepare("SELECT data FROM ledger WHERE kind = 'clock.failed'").all().map(r => JSON.parse(String(r.data)).error)).toEqual(['Error: digest has 400 words; the cap is 250'])
    } finally {
      ro.close()
      client.close()
    }
  })
})

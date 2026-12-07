import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { handsPaths, newKey } from '@daemon/contract'
import { HandsClient } from '@daemon/core'
import { afterEach, describe, expect, it } from 'vitest'
import { Children, linkProfiles } from '../src/children.ts'
import { HandsServer } from '../src/server.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

const TICKET = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'

async function boot(maxChildren = 4) {
  const root = mkdtempSync(join(tmpdir(), 'daemon-hands-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const paths = handsPaths(root)
  for (const dir of [paths.homesDir, paths.ticketsDir, paths.profilesDir, join(paths.keyFile, '..')]) mkdirSync(dir, { recursive: true })
  const work = join(paths.ticketsDir, TICKET, 'work')
  mkdirSync(work, { recursive: true })
  const children = new Children(paths, { command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'echo-agent.mjs')], cwd: root }, maxChildren)
  const key = newKey()
  const server = await HandsServer.listen(paths.pipeName, key, children)
  writeFileSync(paths.keyFile, key)
  cleanups.push(async () => {
    children.killAll()
    await server.close()
  })
  const client = await HandsClient.connect(paths)
  cleanups.push(() => client.close())
  return { paths, children, client, work }
}

function exchange(socket: net.Socket, message: unknown): Promise<Record<string, unknown>> {
  const lines = createInterface({ input: socket })
  return new Promise((resolve) => {
    lines.once('line', (line) => {
      lines.close()
      resolve(JSON.parse(line))
    })
    socket.write(`${JSON.stringify(message)}\n`)
  })
}

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('hands daemon', () => {
  it('spawns a child per worker session and bridges its stdio over an attached connection', async () => {
    const { paths, client, work } = await boot()
    process.env.SECRET_TOKEN = 'must-not-cross'
    cleanups.push(() => { delete process.env.SECRET_TOKEN })

    const { spawnId, pid } = await client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: work, env: { DAEMON_BROKER_URL: 'http://127.0.0.1:1/t/x' } })
    expect(pid).toBeGreaterThan(0)
    const stdio = await HandsClient.attach(paths, spawnId)
    const echoed = await exchange(stdio, { jsonrpc: '2.0', id: 1, method: 'initialize' })
    expect(echoed.echo).toEqual({ jsonrpc: '2.0', id: 1, method: 'initialize' })

    // Its own DSH_HOME and temp per Ticket; only allowlisted variables; loopback bypasses the proxy.
    const env = echoed.env as Record<string, string | null>
    const home = join(paths.homesDir, TICKET)
    expect(env).toMatchObject({ DSH_HOME: home, TEMP: join(home, 'tmp'), DAEMON_TICKET_ID: TICKET, DAEMON_BROKER_URL: 'http://127.0.0.1:1/t/x', SECRET_TOKEN: null })
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.PATH).not.toBeNull()
    expect(lstatSync(join(home, 'profiles')).isDirectory()).toBe(true)

    expect((await client.list()).map(c => [c.ticketId, c.session, c.attached])).toEqual([[TICKET, 'leg-1', true]])
  })

  it('a worker runs Corepack from the shared seeded cache, without prompts or pinning', async () => {
    const { paths, client, work } = await boot()
    mkdirSync(paths.corepackDir, { recursive: true })
    const { spawnId } = await client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: work, env: {} })
    const env = (await exchange(await HandsClient.attach(paths, spawnId), { jsonrpc: '2.0', id: 1, method: 'initialize' })).env as Record<string, string | null>
    // npm's cache stays the account's own: the Linux sandbox may write the account home, not the Ticket home.
    expect(env).toMatchObject({ COREPACK_HOME: paths.corepackDir, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', COREPACK_ENABLE_AUTO_PIN: '0', npm_config_cache: null })
    // On Windows `pnpm` resolves to Corepack's pnpm.ps1, which the account's Restricted policy refused.
    expect(env.PSExecutionPolicyPreference).toBe(process.platform === 'win32' ? 'RemoteSigned' : null)
  })

  it('without a seeded cache Corepack keeps its default home, still without prompts', async () => {
    const { paths, client, work } = await boot()
    const { spawnId } = await client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: work, env: {} })
    const env = (await exchange(await HandsClient.attach(paths, spawnId), { jsonrpc: '2.0', id: 1, method: 'initialize' })).env as Record<string, string | null>
    expect(env).toMatchObject({ COREPACK_HOME: null, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' })
  })

  it('each spawn rebuilds the profiles: files are fresh copies, folders are links, the shared profile survives', () => {
    const root = mkdtempSync(join(tmpdir(), 'daemon-profiles-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const shared = join(root, 'shared')
    const own = join(root, 'home', 'profiles')
    mkdirSync(join(shared, 'daemon-hands', 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(shared, 'daemon-hands', 'cordis.yml'), 'shared')
    writeFileSync(join(shared, 'daemon-hands', 'node_modules', 'pkg', 'index.js'), 'kept')
    linkProfiles(shared, own)
    expect(lstatSync(join(own, 'daemon-hands', 'cordis.yml')).isFile()).toBe(true)
    expect(lstatSync(join(own, 'daemon-hands', 'node_modules')).isSymbolicLink()).toBe(true)
    // The worker rewrites its copy; the next spawn starts from the shared one again.
    writeFileSync(join(own, 'daemon-hands', 'cordis.yml'), 'changed by a worker')
    linkProfiles(shared, own)
    expect(readFileSync(join(own, 'daemon-hands', 'cordis.yml'), 'utf8')).toBe('shared')
    expect(readFileSync(join(shared, 'daemon-hands', 'cordis.yml'), 'utf8')).toBe('shared')
    expect(readFileSync(join(shared, 'daemon-hands', 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('kept')
  })

  it('a child dies with its bridge: the host going away never leaves a worker unsupervised', async () => {
    const { paths, client, children, work } = await boot()
    const { spawnId } = await client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: work, env: {} })
    const stdio = await HandsClient.attach(paths, spawnId)
    await exchange(stdio, { ping: 1 })
    stdio.destroy()
    await until(() => children.list().length === 0)
    expect(await client.kill(spawnId)).toBe(false)
  })

  it('refuses a cwd outside the Ticket folder, a second bridge, more children than the cap, and a bad key', async () => {
    const { paths, client, work } = await boot(1)
    await expect(client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: paths.root, env: {} })).rejects.toMatchObject({ code: 'bad-cwd' })
    await expect(client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: join(work, '..', '..', '..'), env: {} })).rejects.toMatchObject({ code: 'bad-cwd' })
    const { spawnId } = await client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: work, env: {} })
    await expect(client.spawn({ ticketId: TICKET, session: 'leg-2', cwd: work, env: {} })).rejects.toMatchObject({ code: 'too-many' })
    await HandsClient.attach(paths, spawnId)
    await expect(HandsClient.attach(paths, spawnId)).rejects.toMatchObject({ code: 'attached' })
    // Env names outside the allowlist are refused by schema.
    await expect(client.spawn({ ticketId: TICKET, session: 'leg-1', cwd: work, env: { OPENAI_API_KEY: 'x' } as never })).rejects.toMatchObject({ code: 'invalid-request' })

    writeFileSync(paths.keyFile, newKey())
    await expect(HandsClient.connect(paths)).rejects.toThrow(/prove the pipe key/)
    expect(existsSync(paths.keyFile)).toBe(true)
  })
})

describe('hands daemon frames', () => {
  it('a frame whose non-ASCII path arrives split across chunks is read whole', async () => {
    const { paths } = await boot()
    const folder = join(paths.ticketsDir, TICKET, 'café')
    mkdirSync(folder)
    const { connect } = await import('node:net')
    const { newNonce, proof } = await import('@daemon/contract')
    const key = readFileSync(paths.keyFile, 'utf8')
    const socket = connect(paths.pipeName)
    cleanups.push(() => void socket.destroy())
    await new Promise(resolve => socket.once('connect', resolve))
    const challenge = await exchange(socket, { type: 'hello', nonce: newNonce() })
    expect(await exchange(socket, { type: 'auth', proof: proof(key, 'client', String(challenge.nonce)) })).toEqual({ type: 'ready' })
    const bytes = Buffer.from(`${JSON.stringify({ op: 'measure', kind: 'layout', path: folder })}\n`, 'utf8')
    const cut = bytes.indexOf(Buffer.from('é', 'utf8')) + 1
    const answer = new Promise<Record<string, unknown>>((resolve) => {
      const lines = createInterface({ input: socket })
      lines.once('line', (line) => {
        lines.close()
        resolve(JSON.parse(line))
      })
    })
    socket.write(bytes.subarray(0, cut))
    await new Promise(resolve => setTimeout(resolve, 30))
    socket.write(bytes.subarray(cut))
    const reply = await answer
    expect(reply.ok).toBe(true)
    expect(reply.measured).not.toBeNull()
  })
})

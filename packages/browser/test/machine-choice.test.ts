import { mkdtempSync, rmSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type LinkedMachine, MachineChoice, MachineQuestion } from '../src/machine-choice.ts'
import { McpEndpoint } from '../src/mcp.ts'
import type { Sessions } from '../src/sessions.ts'
import { type Connect, YourChrome } from '../src/your-chrome.ts'

/** Several of the owner's computers at once: each chat keeps to one, and daemon asks when it cannot tell. */

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'daemon-machines-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

const LAPTOP: LinkedMachine = { name: 'laptop', platform: 'win32' }
const DEVBOX: LinkedMachine = { name: 'devbox', platform: 'linux' }

function fakeChrome(): Browser {
  const pages = [{ title: async () => 'mail' }] as unknown as Page[]
  const browser = {
    contexts: () => [context],
    newContext: async () => context,
    once: () => {},
    close: async () => {},
    isConnected: () => true,
  } as unknown as Browser
  const context = { pages: () => pages, on: () => {}, close: async () => {}, browser: () => browser } as unknown as BrowserContext
  return browser
}

describe('which computer a chat works on', () => {
  it('uses the only computer linked, asks when there are several, and never swaps a chat\'s computer for another', async () => {
    let linked = [LAPTOP]
    const file = join(dir(), 'chat-machines.json')
    const choice = new MachineChoice({ file, linked: async () => linked })
    expect(await choice.pick('chat-a')).toBe('laptop')
    choice.set('chat-a', 'laptop')

    linked = [LAPTOP, DEVBOX]
    expect(await choice.pick('chat-a')).toBe('laptop')
    const question = await choice.pick('chat-b').catch((error: unknown) => error)
    expect(question).toBeInstanceOf(MachineQuestion)
    expect((question as Error).message).toContain('laptop (Windows), devbox (Linux)')
    expect((question as MachineQuestion).quiet).toBe(false)
    expect(await choice.pick('chat-b', 'devbox')).toBe('devbox')

    linked = [DEVBOX]
    await expect(choice.pick('chat-a')).rejects.toMatchObject({ message: 'laptop is not linked right now.', quiet: false })
    await expect(choice.pick('chat-a', 'nowhere')).rejects.toThrow(/nowhere is not linked/)
    linked = []
    await expect(choice.pick('chat-c')).rejects.toMatchObject({ quiet: true })

    // The ties outlive a restart of the service.
    expect(new MachineChoice({ file, linked: async () => linked }).of('chat-a')).toBe('laptop')
    choice.set('chat-a', null)
    expect(new MachineChoice({ file, linked: async () => linked }).of('chat-a')).toBeNull()
  })

  it('a fixed computer in the settings wins over asking', async () => {
    const choice = new MachineChoice({ file: join(dir(), 'c.json'), linked: async () => [LAPTOP, DEVBOX], fixed: 'devbox' })
    expect(await choice.pick('chat-a')).toBe('devbox')
  })
})

/** The MCP endpoint over HTTP, the way an agent of the owner's app speaks to it. */
async function endpoint(linked: LinkedMachine[]) {
  const connect = vi.fn<Connect>(async request => ({ browser: fakeChrome(), site: request.site ?? 'laptop' }))
  const chrome = new YourChrome({ connect, outputDir: dir() })
  const machines = new MachineChoice({ file: join(dir(), 'chat-machines.json'), linked: async () => linked })
  const mcp = new McpEndpoint({
    chrome, machines, sessions: {} as Sessions,
    callerOf: header => (header === 'owner' ? { kind: 'owner', scope: 'owner', uploadRoots: [] } : null),
    listBrowserTools: async () => [], read: async () => ({}) as never,
  })
  const server: Server = createServer((req, res) => void mcp.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => chrome.closeAll(), () => new Promise(resolve => server.close(resolve)))
  const port = (server.address() as AddressInfo).port
  const agent = async (key: string, chat: string) => {
    mcp.bindChat(key, chat)
    let session = ''
    let id = 1
    const rpc = async (method: string, params: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-daemon-caller': 'owner', 'x-daemon-agent': key, ...session === '' ? {} : { 'mcp-session-id': session } },
        body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }),
      })
      session = res.headers.get('mcp-session-id') ?? session
      return (await res.json() as { result: { content: Array<{ text: string }>, isError?: boolean } }).result
    }
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    return (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args }).then(r => ({ text: r.content.map(p => p.text).join('\n'), error: r.isError === true }))
  }
  return { connect, chrome, machines, agent }
}

describe('the browser tools with several computers linked', () => {
  it('stops and tells the agent to ask the owner, then keeps the chat on the computer they named', async () => {
    const { connect, machines, agent } = await endpoint([LAPTOP, DEVBOX])
    const call = await agent('0000aaaa-0000-4000-8000-000000000001', 'chat-a')
    const asked = await call('browser_tabs', { action: 'list' })
    expect(asked).toMatchObject({ error: true, text: expect.stringContaining('Ask the owner which one this chat should use') })
    expect(connect).not.toHaveBeenCalled()

    const opened = await call('browser_session_open', { browser: 'chrome', machine: 'devbox' })
    expect(opened.error).toBe(false)
    expect(JSON.parse(opened.text)).toMatchObject({ browser: 'your Chrome', machine: 'devbox' })
    expect(machines.of('chat-a')).toBe('devbox')
    expect(connect).toHaveBeenLastCalledWith({ which: 'own', caller: 'owner', site: 'devbox' })

    expect(await call('browser_session_open', { browser: 'chrome', machine: 'nowhere' })).toMatchObject({ error: true, text: 'nowhere is not linked right now.' })
    expect(machines.of('chat-a')).toBe('devbox')
  })

  it('two chats drive two computers at the same time, each on its own connection', async () => {
    const { connect, chrome, machines, agent } = await endpoint([LAPTOP, DEVBOX])
    machines.set('chat-a', 'laptop')
    machines.set('chat-b', 'devbox')
    const a = await agent('0000aaaa-0000-4000-8000-00000000000a', 'chat-a')
    const b = await agent('0000aaaa-0000-4000-8000-00000000000b', 'chat-b')
    const [onA, onB] = await Promise.all([a('browser_session_open', { browser: 'chrome' }), b('browser_session_open', { browser: 'chrome' })])
    expect(JSON.parse(onA.text).machine).toBe('laptop')
    expect(JSON.parse(onB.text).machine).toBe('devbox')
    expect(connect.mock.calls.map(c => c[0].site).sort()).toEqual(['devbox', 'laptop'])
    expect(chrome.status('laptop').own).toBe('connected on laptop')
    expect(chrome.status('devbox').own).toBe('connected on devbox')
  })

  it('with one computer linked a chat just uses it, and is tied to it once it worked there', async () => {
    const { machines, agent } = await endpoint([LAPTOP])
    const call = await agent('0000aaaa-0000-4000-8000-000000000003', 'chat-c')
    const opened = await call('browser_session_open', { browser: 'chrome' })
    expect(JSON.parse(opened.text).machine).toBe('laptop')
    expect(machines.of('chat-c')).toBe('laptop')
  })

  it('a connection dropped after a day idle comes back on the next call, still tied to its chat', async () => {
    const { connect, machines, agent } = await endpoint([LAPTOP, DEVBOX])
    machines.set('chat-a', 'devbox')
    const a = await agent('0000aaaa-0000-4000-8000-00000000000a', 'chat-a')
    expect((await a('browser_session_open', { browser: 'chrome' })).error).toBe(false)

    const later = Date.now() + 25 * 3_600_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => later)
    cleanups.push(() => clock.mockRestore())
    await agent('0000aaaa-0000-4000-8000-00000000000b', 'chat-b')

    const [first, second] = await Promise.all([a('browser_session_open', { browser: 'chrome' }), a('browser_session_open', { browser: 'chrome' })])
    expect(JSON.parse(first.text).machine).toBe('devbox')
    expect(JSON.parse(second.text).machine).toBe('devbox')
    expect(connect).toHaveBeenLastCalledWith({ which: 'own', caller: 'owner', site: 'devbox' })
  })
})

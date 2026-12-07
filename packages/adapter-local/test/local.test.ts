import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InboundEvent } from '@daemon/contract'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalAdapter } from '../src/index.ts'

const dirs: string[] = []
const aborts: AbortController[] = []
afterEach(() => {
  aborts.splice(0).forEach(a => a.abort())
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})

async function eventually(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('local adapter', () => {
  it('turns inbox files into messages in name order, moves them to done, and writes replies to the outbox', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-local-'))
    dirs.push(dir)
    const adapter = new LocalAdapter({ dir, pollMs: 20 })
    const events: InboundEvent[] = []
    const abort = new AbortController()
    aborts.push(abort)
    void adapter.start(e => events.push(e), abort.signal)
    writeFileSync(join(dir, 'inbox', '001.json'), JSON.stringify({ from: 'owner', text: 'first' }))
    writeFileSync(join(dir, 'inbox', '002.json'), JSON.stringify({ from: 'owner', text: 'second', quoted: [{ text: 'pasted' }] }))
    writeFileSync(join(dir, 'inbox', '003.json'), 'not json')
    writeFileSync(join(dir, 'inbox', '004.json'), JSON.stringify({ from: 'owner', text: 'in a group', kind: 'group', chat: 'team', title: 'Team' }))
    await eventually(() => events.length === 3 && existsSync(join(dir, 'inbox', 'rejected', '003.json')))
    expect(events.map(e => [e.text, e.platformEventId, e.addressedToAgent])).toEqual([['first', '001.json', true], ['second', '002.json', true], ['in a group', '004.json', false]])
    expect(events[2]!.conversation).toEqual({ platformChatId: 'team', kind: 'group', title: 'Team' })
    expect(events[1]!.quoted).toEqual([{ text: 'pasted' }])
    expect(readdirSync(join(dir, 'inbox', 'done')).sort()).toEqual(['001.json', '002.json', '004.json'])

    await adapter.send({ itemId: 'i1', platformChatId: 'owner', platformThreadId: null, text: 'hello back', buttons: [], replyToPlatformMessageId: '002.json', attachments: [] })
    const [reply] = readdirSync(join(dir, 'outbox'))
    expect(JSON.parse(readFileSync(join(dir, 'outbox', reply!), 'utf8'))).toMatchObject({ chat: 'owner', text: 'hello back', replyTo: '002.json' })
  })
})

import type { Conclusion, ConclusionBatch } from '@daemon/contract'
import { withReadOnly } from '@daemon/core'
import { describe, expect, it } from 'vitest'
import { recall } from '../src/recall.ts'
import { eventually, setup } from './kernel-fixture.ts'

function conclusion(c: Partial<Conclusion> & Pick<Conclusion, 'about' | 'text' | 'evidence'>): Conclusion {
  return { kind: 'explicit', keywords: [], premises: [], confidence: 'high', ...c }
}

function batchOf(conclusions: Conclusion[], extra: Partial<ConclusionBatch> = {}): ConclusionBatch {
  return { conclusions, supersedes: [], episodeSummary: '', ...extra }
}

describe('memory Level 1, kernel side', () => {
  it('finds words unique to an episode even when a long query needs term selection', async () => {
    const { client, owner, paths } = await setup()
    const batch = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    await client.call('memory.applyDerived', {
      personId: owner, upTo: batch.upTo, batch: batchOf([], { episodeSummary: 'The release codename is Marigold.' }),
    })
    for (const query of ['Marigold', 'red blue yellow green pink violet orange purple silver Marigold']) {
      const result = withReadOnly(paths.dbPath, db => recall(db, { personIds: [owner], query, now: new Date(), maxChars: 4800 }))
      expect(result.items.map(item => item.kind)).toEqual(['episode'])
    }
  })

  it('a quote that is not an exact substring of the cited message is rejected and logged; valid conclusions are stored', async () => {
    const { client, q, owner } = await setup()
    const batch = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    expect(batch.messages.map(m => m.role)).toEqual(['person', 'person', 'agent'])
    const [shell, team] = batch.messages

    const result = await client.call('memory.applyDerived', {
      personId: owner, upTo: batch.upTo, batch: batchOf([
        conclusion({ about: owner, text: 'Writes scripts in PowerShell.', keywords: ['Shell', 'scripting', 'pwsh'], evidence: [{ messageId: shell!.id, quote: 'I write all my scripts in it now' }] }),
        conclusion({ about: owner, text: 'Ships billing on Fridays.', evidence: [{ messageId: team!.id, quote: 'My team deploys billing on Fridays.' }] }),
        conclusion({ about: owner, text: 'Team ships the billing service weekly.', evidence: [{ messageId: team!.id, quote: 'My team ships the billing service on Fridays' }] }),
      ]),
    })
    expect(result).toMatchObject({ accepted: 2, rejected: 1, outcome: 'ok', paused: false })
    expect(q('SELECT kind, text, keywords, origin, confidence FROM mem_facts ORDER BY text')).toEqual([
      { kind: 'explicit', text: 'Team ships the billing service weekly.', keywords: '', origin: 'deriver', confidence: 'high' },
      { kind: 'explicit', text: 'Writes scripts in PowerShell.', keywords: 'shell scripting pwsh', origin: 'deriver', confidence: 'high' },
    ])
    expect(q<{ data: string }>("SELECT data FROM ledger WHERE kind = 'memory.rejected'").map(r => JSON.parse(r.data))).toEqual([
      { item: 'conclusion 1', reason: `quote is not an exact part of ${team!.id}` },
    ])
  })

  it('rejects explicit evidence from daemon\'s reply, a deduction without a premise and a supersede of an unknown fact; keeps a deduction, a supersede and the episode', async () => {
    const { client, q, owner } = await setup()
    const batch = await client.call('memory.deriveBatch', { personId: owner, max: 1 })
    expect(batch.pending).toBe(3)
    const [shell] = batch.messages
    const first = await client.call('memory.applyDerived', {
      personId: owner, upTo: batch.upTo, batch: batchOf([conclusion({ about: owner, text: 'Used bash before.', evidence: [{ messageId: shell!.id, quote: 'I moved from bash to PowerShell' }] })]),
    })
    expect(first.accepted).toBe(1)
    const bashFact = q<{ id: string }>("SELECT id FROM mem_facts WHERE text = 'Used bash before.'")[0]!.id

    const rest = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    expect(rest.messages.map(m => m.role)).toEqual(['person', 'agent'])
    const [team, reply] = rest.messages
    const result = await client.call('memory.applyDerived', {
      personId: owner, upTo: rest.upTo, batch: batchOf([
        conclusion({ about: owner, text: 'Uses PowerShell.', evidence: [{ messageId: reply!.id, quote: 'use PowerShell' }] }),
        conclusion({ about: owner, kind: 'deductive', text: 'Probably works on Windows.', evidence: [{ messageId: reply!.id, quote: 'use PowerShell' }], premises: [bashFact] }),
        conclusion({ about: owner, kind: 'deductive', text: 'Is a developer.', evidence: [{ messageId: team!.id, quote: 'billing service' }] }),
        conclusion({ about: owner, text: 'No longer uses bash for scripts.', evidence: [{ messageId: team!.id, quote: 'My team' }] }),
        conclusion({ about: owner, text: 'Team ships on Fridays.', evidence: [{ messageId: team!.id, quote: 'ships the billing service on Fridays' }] }),
      ], { supersedes: [{ factId: bashFact, byIndex: 3, reason: 'moved to PowerShell' }, { factId: 'f_nothere', byIndex: 4, reason: 'x' }], episodeSummary: 'Talked about shells and the Friday billing release.' }),
    })
    expect(result).toMatchObject({ accepted: 3, rejected: 3, superseded: 1, outcome: 'ok' })
    expect(q("SELECT text, status FROM mem_facts WHERE id = ?", bashFact)).toEqual([{ text: 'Used bash before.', status: 'superseded' }])
    const reasons = q<{ data: string }>("SELECT data FROM ledger WHERE kind = 'memory.rejected'").map(r => JSON.parse(r.data).reason as string)
    expect(reasons).toEqual([
      `explicit evidence ${reply!.id} was not written by the person`,
      'deductive without premises',
      'supersedes a fact that is not active',
    ])
    expect(q('SELECT source, summary FROM mem_episodes')).toEqual([{ source: 'deriver', summary: 'Talked about shells and the Friday billing release.' }])

    // The cursor moved: nothing is pending, and a repeat of the same result stores nothing.
    expect((await client.call('memory.deriveBatch', { personId: owner, max: 50 })).messages).toEqual([])
    const repeat = await client.call('memory.applyDerived', { personId: owner, upTo: rest.upTo, batch: batchOf([conclusion({ about: owner, text: 'Again.', evidence: [{ messageId: team!.id, quote: 'My team' }] })]) })
    expect(repeat.accepted).toBe(0)
  })

  it('drops a mostly rejected batch whole, and three in a row pause Level 1', async () => {
    const { client, q, owner } = await setup()
    const all = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    const [shell] = all.messages
    const good = conclusion({ about: owner, text: 'Writes scripts in PowerShell.', evidence: [{ messageId: shell!.id, quote: 'PowerShell' }] })
    const bad = conclusion({ about: owner, text: 'Invented.', evidence: [{ messageId: shell!.id, quote: 'never said this' }] })
    const outcomes = []
    for (let upTo = all.upTo - 2; upTo <= all.upTo; upTo++) {
      outcomes.push(await client.call('memory.applyDerived', { personId: owner, upTo, batch: batchOf([good, bad, bad]) }))
    }
    expect(outcomes.map(o => [o.outcome, o.paused])).toEqual([['bad', false], ['bad', false], ['bad', true]])
    expect(q('SELECT 1 FROM mem_facts')).toEqual([])
  })

  it('keeps the owner only and refuses an `about` other than the batch\'s Person', async () => {
    const { client, q, owner } = await setup()
    await expect(client.call('memory.deriveBatch', { personId: 'p_nobody', max: 5 })).rejects.toThrow(/owner only/)
    const batch = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    const result = await client.call('memory.applyDerived', {
      personId: owner, upTo: batch.upTo, batch: batchOf([conclusion({ about: 'p_someone', text: 'Likes tea.', evidence: [{ messageId: batch.messages[0]!.id, quote: 'bash' }] })]),
    })
    expect(result).toMatchObject({ accepted: 0, outcome: 'bad' })
    expect(q('SELECT 1 FROM mem_facts')).toEqual([])
  })

  it('a /forget of the newest messages hides no later message from the deriver, whether or not it held them', async () => {
    const { adapter, client, q, owner } = await setup()
    const forget = async (what: string) => {
      const before = adapter.sent.length
      adapter.receive({ from: 'eli', text: '', command: { name: 'forget', args: what } })
      await eventually(() => adapter.sent.length === before + 1)
      adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: adapter.sent[before]!.buttons[0]!.id } })
      await eventually(() => adapter.sent.length === before + 2)
    }
    const say = async (text: string) => {
      adapter.receive({ from: 'eli', text })
      await eventually(() => q('SELECT 1 FROM mem_messages WHERE text = ?', text).length === 1)
    }
    const pending = async () => (await client.call('memory.deriveBatch', { personId: owner, max: 50 })).messages.map(m => m.text)

    // Read by the deriver, then forgotten.
    await say('The zebra sleeps on the desk.')
    const read = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    await client.call('memory.applyDerived', { personId: owner, upTo: read.upTo, batch: batchOf([], { episodeSummary: '' }) })
    await forget('zebra')
    await say('The first note after it.')
    expect(await pending()).toEqual(['The first note after it.'])

    // Forgotten while the deriver still holds the batch.
    await say('The otter sleeps on the desk.')
    const held = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    await forget('otter')
    await say('The second note after it.')
    await client.call('memory.applyDerived', { personId: owner, upTo: held.upTo, batch: batchOf([], { episodeSummary: 'A pet sleeps in the office.' }) })
    expect(q('SELECT 1 FROM mem_episodes')).toEqual([])
    expect(await pending()).toEqual(['The second note after it.'])
  })

  it('/forget deletes derived facts and deriver summaries, and recall never brings them back', async () => {
    const { adapter, client, q, owner, paths } = await setup()
    const batch = await client.call('memory.deriveBatch', { personId: owner, max: 50 })
    const [shell] = batch.messages
    await client.call('memory.applyDerived', {
      personId: owner, upTo: batch.upTo, batch: batchOf([conclusion({ about: owner, text: 'Writes scripts in PowerShell.', evidence: [{ messageId: shell!.id, quote: 'PowerShell' }] })], { episodeSummary: 'Started writing scripts using a different shell.' }),
    })
    const search = () => withReadOnly(paths.dbPath, db => recall(db, { personIds: [owner], query: 'powershell scripts', now: new Date(), maxChars: 4800 }))
    expect(search().items.map(i => i.kind)).toEqual(expect.arrayContaining(['explicit', 'episode', 'message']))

    const before = adapter.sent.length
    adapter.receive({ from: 'eli', text: '', command: { name: 'forget', args: 'PowerShell' } })
    await eventually(() => adapter.sent.length === before + 1)
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: adapter.sent[before]!.buttons[0]!.id } })
    await eventually(() => adapter.sent.length === before + 2)
    expect(q('SELECT 1 FROM mem_facts')).toEqual([])
    expect(q('SELECT 1 FROM mem_episodes')).toEqual([])
    expect(search().items).toEqual([])
  })
})

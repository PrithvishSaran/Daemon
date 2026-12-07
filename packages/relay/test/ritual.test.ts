import type { CampaignView, CheckInput, TicketView } from '@daemon/contract'
import { describe, expect, it } from 'vitest'
import { checkerPrompt } from '../src/checker-prompt.ts'
import { campaignPrompt, ritualPrompt } from '../src/ritual.ts'

const ticket = {
  ticketId: 't', class: 'campaign', title: 'Build textkit', stage: 'running', reason: null, threadId: 'th', entryId: 'e',
  requester: { kind: 'person', id: 'p' }, mandate: { strength: 'explicit', policyRevision: 1, scope: 'Build it.', egressAllow: [] },
  contractRev: 1, criteria: [{ text: 'It works', quote: null }], budgetPct: null, minutes: null, maxRounds: 50, legs: 4, unseenNotes: 0, lastReport: null, workspace: { name: 'x-build-textkit-t', attached: null, mode: null, delivered: null }, createdAt: 'x',
} satisfies TicketView

const contract = { criteria: [{ id: 'tests', text: 'Tests pass', check: { kind: 'command' as const, command: 'node --test', expectExit: 0, timeoutSeconds: 300 }, covers: [0] }] }
const task = (taskId: string, evidence: string[], passes = false) => ({ taskId, title: `Do ${taskId}`, priority: 1, criteria: [], passes, evidence, source: 'planner' as const })

describe('campaign ritual', () => {
  it('picks the first task with no recorded evidence: passes is the checker\'s, set only at the end', () => {
    const view: CampaignView = { contract: { rev: 1, signed: true, body: contract }, tasks: [task('t1', ['node --test: ok']), task('t2', []), task('t3', [])], progressTail: [], lastHandoff: null, memoryFlush: 'Decided: commander.' }
    const prompt = campaignPrompt(ticket, view, [], { leg: 5, restarted: false })
    expect(prompt).toContain('4. Pick one: t2 ("Do t2"). One task per leg.')
    expect(prompt).toMatch(/Done by earlier legs[^\n]*\n- t1: Do t1/)
    expect(prompt).toContain('Decided: commander.')

    const allDone: CampaignView = { ...view, tasks: [task('t1', ['ok']), task('t2', ['ok'])] }
    const last = campaignPrompt(ticket, allDone, [], { leg: 6, restarted: false })
    expect(last).toContain('no task is left; run the contract checks, then hand off "done"')
    expect(last).toContain('run that contract criterion with baton_run instead')
    expect(last).not.toContain('copy of the requester')
  })

  it('a Ticket on an owner folder is told its working folder is that folder\'s copy', () => {
    const attached = { ...ticket, workspace: { ...ticket.workspace, attached: 'C:\\work\\site', mode: 'copy' as const } }
    const view: CampaignView = { contract: { rev: 1, signed: true, body: contract }, tasks: [task('t1', [])], progressTail: [], lastHandoff: null, memoryFlush: null }
    expect(campaignPrompt(attached, view, [], { leg: 2, restarted: false })).toContain('Your working folder is a copy of the requester\'s folder C:\\work\\site; it is already attached')
    expect(ritualPrompt({ ...attached, class: 'quick' }, [], { leg: 1, restarted: false })).toContain('you cannot and need not touch the original folder')
    // A scope that says "the original" must not stop a read-only check on the copy (found live).
    expect(ritualPrompt({ ...attached, class: 'quick' }, [], { leg: 1, restarted: false })).toContain('a scope that names the original folder means this copy')
    expect(ritualPrompt({ ...attached, class: 'quick' }, [], { leg: 1, restarted: false })).toContain('same branch, same commit, same files')
    const direct = ritualPrompt({ ...attached, class: 'quick', workspace: { ...attached.workspace, mode: 'direct' } }, [], { leg: 1, restarted: false })
    expect(direct).toContain('Your working folder is the requester\'s own folder C:\\work\\site, attached for you to work in directly')
    expect(direct).not.toContain('copy of the requester')
    expect(direct).not.toContain('means this copy')
  })

  it('the sign-off prompt says nothing is built yet, so missing files are no reason to fail', () => {
    const input: CheckInput = { checkId: 'c', ticketId: 't', kind: 'signoff', title: 'Build textkit', scope: 'Build it.', requesterCriteria: [{ text: 'It works', quote: null }], contract: { rev: 1, sha256: 'h', body: contract }, tasks: [], bearerLeg: 1 }
    expect(checkerPrompt(input, [], '')).toContain('Never fail a criterion because the files it would check do not exist yet.')
    expect(checkerPrompt({ ...input, kind: 'verdict' }, [], '')).toMatch(/Never fail a criterion because your\nown run was refused/)
  })
})

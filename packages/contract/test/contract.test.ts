import { describe, expect, it } from 'vitest'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import {
  ASK_ANSWER_JSON_SCHEMA, AskAnswerSchema, CANDIDATE_BATCH_JSON_SCHEMA, CandidateBatchSchema, CONCLUSION_BATCH_JSON_SCHEMA, ConclusionBatchSchema, DREAM_BATCH_JSON_SCHEMA, DreamBatchSchema,
  FrameDecoder, MAX_FRAME_BYTES, PolicySchema, encodeFrame, newKey, newNonce, proof, resolvePaths, verifyProof,
} from '../src/index.ts'

describe('paths', () => {
  it('derives everything from DAEMON_HOME and never uses ~/.dsh', () => {
    const p = resolvePaths({ DAEMON_HOME: 'C:\\x\\.daemon' })
    expect(p.osHome).toBe('C:\\x\\.daemon\\os')
    expect(p.dbPath).toBe('C:\\x\\.daemon\\os\\os.db')
    expect(p.stopFile).toBe('C:\\x\\.daemon\\os\\supervisor\\STOP')
    expect(JSON.stringify(p)).not.toMatch(/\.dsh[\\/"]/)
  })

  it.runIf(process.platform === 'win32')('names a local named pipe', () => {
    expect(resolvePaths({ DAEMON_HOME: 'C:\\a' }).pipeName).toMatch(/^\\\\\.\\pipe\\daemon-kernel-[0-9a-f]{16}$/)
  })

  it('gives each home its own pipe', () => {
    expect(resolvePaths({ DAEMON_HOME: 'C:\\a' }).pipeName).not.toBe(resolvePaths({ DAEMON_HOME: 'C:\\b' }).pipeName)
  })
})

describe('framing', () => {
  it('reassembles frames split across chunks', () => {
    const d = new FrameDecoder()
    const wire = encodeFrame({ a: 1 }) + encodeFrame({ b: 2 })
    expect(d.push(wire.slice(0, 5))).toEqual([])
    expect(d.push(wire.slice(5))).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('rejects an oversized frame', () => {
    expect(() => new FrameDecoder().push('x'.repeat(MAX_FRAME_BYTES + 1))).toThrow(/too large/)
  })
})

describe('policy', () => {
  it('a revision written before the gateway section existed still parses, with gateway defaults', () => {
    const price = { uncached: 25, cached: 1.25, output: 125 }
    const route = { provider: 'openai-codex', model: 'gpt-6.1-terra' }
    const oldRevision = {
      models: { 'gpt-6.1-terra': price },
      routes: { default: route, demanding: route, roles: {} },
      caps: { dailyGlobalPct: null, perTicketPct: null, learningDailyPct: null, memoryDailyPct: null },
      quota: { weeklyPerPrimary: 0.156, conservativeWindowDays: 14, ownScaleDriftPct: 30, ownScaleMinDays: 8, health: { maxWapePct: 25, maxAbsSignedErrorPct: 20, maxUnderPredictedShare: 0.33 } },
    }
    const policy = PolicySchema.parse(oldRevision)
    expect(policy.gateway.wordCaps).toMatchObject({ ack: 60, answer: 150, question: 80 })
    expect(policy.gateway.gate).toEqual({ ownerNotAddressed: 'inferred', knownNoTicket: 'ignore', webhooks: {} })
    expect(policy.router).toMatchObject({ rules: [], batchMax: 10, maxAttempts: 3 })
    expect(policy.memory.level1).toMatchObject({ enabled: true, idleSeconds: 120, minMessages: 10, effort: { derive: 'low', dream: 'medium' } })
  })
})

describe('auth', () => {
  it('accepts the right proof and rejects a wrong key, role or nonce', () => {
    const key = newKey()
    const nonce = newNonce()
    const p = proof(key, 'client', nonce)
    expect(verifyProof(key, 'client', nonce, p)).toBe(true)
    expect(verifyProof(newKey(), 'client', nonce, p)).toBe(false)
    expect(verifyProof(key, 'server', nonce, p)).toBe(false)
    expect(verifyProof(key, 'client', newNonce(), p)).toBe(false)
    expect(verifyProof(key, 'client', nonce, 42)).toBe(false)
  })
})

describe('memory Level 1 schemas', () => {
  const schemas = [
    ['ConclusionBatch', CONCLUSION_BATCH_JSON_SCHEMA, ConclusionBatchSchema, {
      conclusions: [{ about: 'p_1', kind: 'explicit', text: 'Prefers PowerShell.', keywords: ['shell', 'powershell', 'scripts'], evidence: [{ messageId: 'm_1', quote: 'I prefer PowerShell' }], premises: [], confidence: 'high' }],
      supersedes: [{ factId: 'f_1', byIndex: 0, reason: 'changed shells' }],
      episodeSummary: 'Talked about shells.',
    }],
    ['DreamBatch', DREAM_BATCH_JSON_SCHEMA, DreamBatchSchema, {
      supersedes: [], inductive: [{ text: 'Works mostly on Windows.', keywords: ['windows'], premises: ['f_1', 'f_2', 'f_3'], confidence: 'medium' }],
      card: [{ text: 'Prefers PowerShell.', factIds: ['f_1'] }],
    }],
    ['AskAnswer', ASK_ANSWER_JSON_SCHEMA, AskAnswerSchema, { answer: 'PowerShell.', citations: ['f_1'] }],
    ['CandidateBatch', CANDIDATE_BATCH_JSON_SCHEMA, CandidateBatchSchema, {
      candidates: [{ kind: 'skill-add', skill: 'sandboxed-node-tests', description: 'Proving node tests.', delta: 'Use baton_run.', scope: { taskClasses: ['campaign'] }, check: 'verdict passes', evidence: ['s3'] }],
    }],
  ] as const

  it.each(schemas)('%s is inside dsh\'s outputSchema subset, and both forms accept the same value', (_name, json, zod, sample) => {
    assertObjectJsonSchema(json)
    expect(validateJsonSchemaValue(json, sample)).toEqual([])
    expect(zod.safeParse(sample).success).toBe(true)
    const extra = { ...sample, extra: 1 }
    expect(validateJsonSchemaValue(json, extra)).not.toEqual([])
    expect(zod.safeParse(extra).success).toBe(false)
  })
})

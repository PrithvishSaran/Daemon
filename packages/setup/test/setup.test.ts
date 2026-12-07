import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPatchRowConfig, readYaml, setYamlKeys, upsertPatchRow } from '../src/config-files.ts'
import type { FlowInfo } from '../src/protocol.ts'
import { SetupSession, type SetupUi } from '../src/session.ts'

const dirs: string[] = []
const sessions: SetupSession[] = []
afterEach(() => {
  sessions.splice(0).forEach(s => s.close())
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-setup-'))
  dirs.push(dir)
  return dir
}

describe('config files', () => {
  it('upserts a patch row by id and keeps the owner\'s other rows and comments', () => {
    const file = join(tempDir(), 'cordis.patch.yml')
    writeFileSync(file, '# my notes\n- id: my-row\n  disabled: true\n- id: credentials\n  name: x\n  config: { path: old }\n')
    upsertPatchRow(file, { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local', config: { path: 'C:/new/.credentials.yaml' } })
    upsertPatchRow(file, { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { 'openai-codex': {} } } })
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('# my notes')
    expect(text).toContain('id: my-row')
    expect(readPatchRowConfig(file, 'credentials')).toEqual({ path: 'C:/new/.credentials.yaml' })
    expect(readPatchRowConfig(file, 'llm-pi-ai')).toEqual({ providers: { 'openai-codex': {} } })
  })

  it('creates a patch file that does not exist yet', () => {
    const file = join(tempDir(), 'sub', 'cordis.patch.yml')
    upsertPatchRow(file, { id: 'a', name: 'b', config: {} })
    expect(readPatchRowConfig(file, 'a')).toEqual({})
  })

  it('sets top-level keys of a YAML mapping, keeping the rest', () => {
    const file = join(tempDir(), 'gateway.yaml')
    writeFileSync(file, '# gateway\ndiscord: { enabled: true }\n')
    setYamlKeys(file, { telegram: { enabled: true, tokenRef: 'TELEGRAM_BOT_TOKEN' } })
    expect(readYaml(file)).toEqual({ discord: { enabled: true }, telegram: { enabled: true, tokenRef: 'TELEGRAM_BOT_TOKEN' } })
    expect(readFileSync(file, 'utf8')).toContain('# gateway')
  })
})

describe('setup session (with a stand-in plugin)', () => {
  function ui(answers: Array<string | null>) {
    const notices: string[] = []
    const asked: string[] = []
    const surface: SetupUi = {
      notice: (message, url, code) => notices.push([message, url, code].filter(Boolean).join(' | ')),
      prompt: async (kind, message) => {
        asked.push(`${kind}: ${message}`)
        return answers.shift() ?? null
      },
    }
    return { surface, notices, asked }
  }

  async function open(answers: Array<string | null>) {
    const u = ui(answers)
    const session = await SetupSession.open({
      command: process.execPath,
      args: [join(import.meta.dirname, 'fixtures', 'fake-plugin.ts')],
      cwd: process.cwd(),
      env: {},
    }, u.surface, 20_000)
    sessions.push(session)
    return { session, ...u }
  }

  it('lists flows, relays notices and prompts, and reports the sign-in outcome', async () => {
    const { session, notices, asked } = await open(['good'])
    expect(await session.call<FlowInfo[]>({ op: 'flows' })).toEqual([{ key: 'llm-pi-ai/openai-codex', label: 'OpenAI Codex', methods: [{ id: 'oauth', label: 'Sign in' }] }])
    expect(await session.call({ op: 'sign-in', key: 'llm-pi-ai/openai-codex' })).toBe('authorized')
    expect(notices).toEqual(['Open the page and enter the code | https://auth.example/device | WXYZ-1234'])
    expect(asked).toEqual(['secret: Paste the key'])
  })

  it('a declined prompt ends the sign-in as cancelled; plugin errors reach the caller', async () => {
    const { session } = await open([null])
    expect(await session.call({ op: 'sign-in', key: 'llm-pi-ai/openai-codex' })).toBe('cancelled')
    await expect(session.call({ op: 'status', refs: [], records: [] })).rejects.toThrow(/not available/)
    expect(await session.call({ op: 'set-key', ref: 'TELEGRAM_BOT_TOKEN', value: 'x' })).toEqual({ stored: 'TELEGRAM_BOT_TOKEN' })
  })

  it('fails clearly when the process exits before connecting', async () => {
    await expect(SetupSession.open({ command: process.execPath, args: ['-e', 'process.exit(3)'], cwd: process.cwd(), env: {} }, ui([]).surface, 10_000))
      .rejects.toThrow(/exited with code 3/)
  })
})

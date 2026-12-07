import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { FakeAdapter } from '@daemon/adapter-fake'
import { resolvePaths } from '@daemon/contract'
import { KernelClient, withReadOnly } from '@daemon/core'
import { type RunningKernel, startKernel } from '@daemon/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { replaceOnce, unifiedDiff } from '../src/diff.ts'
import { proposeEditTool } from '../src/propose-edit.ts'
import { replyTool } from '../src/reply-tool.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' })

function repoWith(files: Record<string, string>): string {
  const repo = tempDir('daemon-repo-')
  git(repo, 'init', '-q')
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(repo, name, '..'), { recursive: true })
    writeFileSync(join(repo, name), content)
  }
  git(repo, 'add', '-A')
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
  return repo
}

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('patches git accepts', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`).join('')
  it.each([
    ['a middle line', lines, 'line 6\n', 'line six\n'],
    ['the first line', lines, 'line 1\n', 'line one\n'],
    ['a last line without a newline', 'a\nb\nc', 'c', 'C'],
    ['adding the final newline', 'a\nb\nc', 'c', 'c\n'],
    ['CRLF content', 'one\r\ntwo\r\nthree\r\n', 'two', '2'],
    ['inserting lines', lines, 'line 3\n', 'line 3\nnew a\nnew b\n'],
    ['deleting lines', lines, 'line 4\nline 5\n', ''],
    ['a one-line file', 'only', 'only', 'just this'],
  ])('%s', (_name, before, old, replacement) => {
    const repo = repoWith({ 'src/file.txt': before })
    const after = replaceOnce(before, old, replacement)
    const patchFile = join(repo, '..', `${repo.split(/[\\/]/).at(-1)}.patch`)
    writeFileSync(patchFile, unifiedDiff('src/file.txt', before, after))
    cleanups.push(() => rmSync(patchFile, { force: true }))
    git(repo, 'apply', '--check', patchFile)
    git(repo, 'apply', patchFile)
    expect(readFileSync(join(repo, 'src/file.txt'), 'utf8')).toBe(after)
  })

  it('str_replace semantics: `old` must occur exactly once', () => {
    expect(() => replaceOnce('a a', 'a', 'b')).toThrow(/more than once/)
    expect(() => replaceOnce('abc', 'x', 'y')).toThrow(/does not occur/)
    expect(() => replaceOnce('abc', '', 'y')).toThrow(/must not be empty/)
  })
})

/** A real kernel with owner `eli`, trusted `sam`, and one editable repository. */
async function setup() {
  const home = tempDir('daemon-edit-')
  const paths = resolvePaths({ DAEMON_HOME: home })
  mkdirSync(paths.osHome, { recursive: true })
  writeFileSync(paths.ownerFile, 'accounts: [fake:eli]\n')
  const repo = repoWith({ 'README.md': '# Notes\n\nThis is teh notes repo.\n\nMore below.\n', 'other.txt': 'x\n' })
  const adapter = new FakeAdapter()
  const kernel: RunningKernel = await startKernel({ paths, adapters: [adapter], tickMs: 30 })
  cleanups.unshift(() => kernel.stop())
  const client = await KernelClient.connectTo(paths)
  cleanups.unshift(() => client.close())
  const { policy } = await client.call('policy.current', {})
  await client.call('policy.propose', { policy: { ...policy, gateway: { ...policy.gateway, edits: { editableRepos: [repo] } } }, author: 'test', reason: 'editable repo' })

  adapter.receive({ from: 'sam', text: 'hello' })
  await eventually(() => adapter.sent.length === 1)
  const code = /code: (\S{4}-\S{4})/.exec(adapter.sent[0]!.text)![1]!
  adapter.receive({ from: 'eli', text: '', command: { name: 'pair', args: `${code} as Sam` } })
  await eventually(() => adapter.sent.length === 2)
  adapter.sent.length = 0
  const ask = async (from: string, text: string) => {
    adapter.receive({ from, text })
    await eventually(() => withReadOnly(paths.dbPath, db => db.prepare('SELECT 1 FROM envelopes WHERE text = ?').get(text)) !== undefined)
    const { triggers } = await client.call('triggers.claim', { max: 10 })
    const t = triggers.find(x => x.text === text)!
    return { threadId: t.threadId, triggerId: t.triggerId, envelopeId: t.envelopeId }
  }
  const proposed = new Set<string>()
  const toolFor = (message: { threadId: string, triggerId: string, envelopeId: string }) => ({
    propose: proposeEditTool(client, () => message, () => [repo], id => proposed.add(id)),
    reply: replyTool(client, () => message, id => proposed.has(id)),
  })
  const exec = { callId: 'c1', signal: new AbortController().signal }
  return { paths, adapter, repo, ask, toolFor, exec }
}

describe('edits from chat', () => {
  it('two outbound messages; the applied patch equals the attached .patch; no localhost link', async () => {
    const { adapter, repo, ask, toolFor, exec } = await setup()
    const request = await ask('eli', 'fix the typo in the notes README')
    const tools = toolFor(request)
    const result = await tools.propose.execute({ repo: basename(repo), path: 'README.md', old: 'teh notes', new: 'the notes', summary: 'Fix a typo' }, exec)
    expect(result).toMatchObject({ proposed: true })
    await eventually(() => adapter.sent.length === 1)
    const proposal = adapter.sent[0]!
    expect(proposal.text).toMatch(/^Proposed edit to daemon-repo-\w+\/README\.md: Fix a typo\nThe patch is attached\. Apply it to your checkout\?$/)
    expect(proposal.buttons.map(b => b.label)).toEqual(['Apply', 'Discard'])
    expect(proposal.attachments).toHaveLength(1)
    const attached = readFileSync(proposal.attachments[0]!.path, 'utf8')
    expect(proposal.attachments[0]!.name).toMatch(/^[0-9a-f]{12}-README\.md\.patch$/)

    // The proposal is the whole reply: the Desk cannot add a third message.
    await expect(tools.reply.execute({ purpose: 'answer', text: 'Done!' }, exec)).rejects.toThrow(/already answered by your edit proposal or Ticket acknowledgement/)

    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: proposal.buttons[0]!.id } })
    await eventually(() => adapter.sent.length === 2)
    expect(adapter.sent[1]!.text).toMatch(/^Applied to daemon-repo-\w+\/README\.md\.$/)
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# Notes\n\nThis is the notes repo.\n\nMore below.\n')
    const applied = git(repo, 'diff', '--no-color').split('\n').filter(l => !l.startsWith('index ')).join('\n')
    expect(applied).toBe(attached)
    expect(adapter.sent.some(m => /127\.0\.0\.1|localhost/.test(m.text))).toBe(false)

    // A second press changes nothing and sends nothing.
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: proposal.buttons[0]!.id } })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(adapter.sent).toHaveLength(2)
  })

  it('Discard leaves the checkout unchanged; a press by anyone but the owner is ignored', async () => {
    const { adapter, repo, ask, toolFor, exec } = await setup()
    const tools = toolFor(await ask('eli', 'tidy other.txt'))
    await tools.propose.execute({ repo, path: 'other.txt', old: 'x\n', new: 'y\n', summary: 'x to y' }, exec)
    await eventually(() => adapter.sent.length === 1)
    const [apply, discard] = adapter.sent[0]!.buttons
    adapter.receive({ from: 'sam', text: '', command: { name: 'button', args: apply!.id } })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe('x\n')
    adapter.receive({ from: 'eli', text: '', command: { name: 'button', args: discard!.id } })
    await eventually(() => adapter.sent.length === 2)
    expect(adapter.sent[1]!.text).toMatch(/^Discarded; daemon-repo-\w+\/other\.txt is unchanged\.$/)
    expect(git(repo, 'status', '--porcelain')).toBe('')
  })

  it('refuses a repository not in editableRepos, a path outside the checkout, an ambiguous `old`, and a non-owner', async () => {
    const { adapter, repo, ask, toolFor, exec } = await setup()
    const tools = toolFor(await ask('eli', 'edit things'))
    await expect(tools.propose.execute({ repo: 'C:\\Windows', path: 'win.ini', old: 'a', new: 'b', summary: 's' }, exec)).rejects.toThrow(/not an editable repository/)
    await expect(tools.propose.execute({ repo, path: '../outside.txt', old: 'a', new: 'b', summary: 's' }, exec)).rejects.toThrow(/inside the repository/)
    await expect(tools.propose.execute({ repo, path: 'README.md', old: 'is', new: 'n', summary: 's' }, exec)).rejects.toThrow(/more than once/)
    const fromSam = toolFor(await ask('sam', 'change your readme'))
    await expect(fromSam.propose.execute({ repo, path: 'other.txt', old: 'x', new: 'z', summary: 's' }, exec)).rejects.toMatchObject({ code: 'not-owner' })
    expect(adapter.sent).toEqual([])
  })
})

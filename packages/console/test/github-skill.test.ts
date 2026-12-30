import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installGitHubSkill } from '../src/github-skill.ts'

const commit = 'a'.repeat(40)
const repo = 'https://github.com/demo/tools'
const manifest = 'skills/example/SKILL.md'
const body = '---\nname: example\ndescription: A test skill\n---\nUse scripts/a.js'
let home: string

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'daemon-github-')) })
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

function github(files: Record<string, string>, mode = '100644', bad = '') {
  const tree = Object.entries(files).map(([path, data]) => ({
    path, type: 'blob', mode, size: Buffer.byteLength(data),
    sha: createHash('sha1').update('blob ' + Buffer.byteLength(data) + '\0' + data).digest('hex'),
  }))
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('/commits/')) return new Response(commit)
    if (url.includes('/git/trees/' + commit)) return Response.json({ truncated: false, tree })
    const base = 'https://raw.githubusercontent.com/demo/tools/' + commit + '/'
    if (!url.startsWith(base)) throw Error('Unpinned URL')
    const path = decodeURIComponent(url.slice(base.length))
    return new Response(path === bad ? 'x' : files[path])
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

describe('daemon skill install', () => {
  it('previews a folder, then installs immutable files with their relative paths', async () => {
    const files = { [manifest]: body, 'skills/example/scripts/a.js': 'throw Error()', 'other/SKILL.md': body }
    const fetcher = github(files)
    const preview = await installGitHubSkill(repo + '/tree/main/skills/example', home, true)
    expect(readdirSync(home)).toEqual([])
    expect(preview.files).toEqual(['SKILL.md', 'scripts/a.js'])
    expect(preview.pinned).toBe(repo + '/blob/' + commit + '/' + manifest)
    expect(fetcher).toHaveBeenCalledTimes(3)
    const { dest } = await installGitHubSkill(preview.pinned, home, false)
    expect(readFileSync(join(dest, 'SKILL.md'), 'utf8')).toBe(body)
    expect(readFileSync(join(dest, 'scripts/a.js'), 'utf8')).toBe('throw Error()')
    await expect(installGitHubSkill(preview.pinned, home, false)).rejects.toThrow('Already exists')
  })

  it('selects a unique directory, supports raw links and explains ambiguity', async () => {
    github({ [manifest]: body })
    expect((await installGitHubSkill(repo, home, true)).name).toBe('example')
    await expect(installGitHubSkill(repo + '/blob/main/SKILL.md', home, false)).rejects.toThrow('requested file path')
    expect((await installGitHubSkill('https://raw.githubusercontent.com/demo/tools/main/' + manifest, home, true)).name).toBe('example')
    github({ [manifest]: body, 'tools/other/SKILL.md': body })
    await expect(installGitHubSkill(repo, home, false)).rejects.toThrow('tools/other/SKILL.md')
  })

  it('rejects unsupported sources and unsafe or incomplete bundles', async () => {
    const fetcher = github({ [manifest]: body }, '120000')
    await expect(installGitHubSkill('https://example.org/demo/tools', home, false)).rejects.toThrow('GitHub')
    expect(fetcher).not.toHaveBeenCalled()
    await expect(installGitHubSkill(repo, home, false)).rejects.toThrow('regular files')
    github({ [manifest]: body, 'skills/example/../other': 'x' })
    await expect(installGitHubSkill(repo, home, false)).rejects.toThrow('file name')
    github({ [manifest]: body.replace('example', 'Bad_Name') })
    await expect(installGitHubSkill(repo, home, false)).rejects.toThrow('kebab-case')
    github({ [manifest]: body, 'skills/example/reference': 'abc' }, '100644', 'skills/example/reference')
    await expect(installGitHubSkill(repo, home, false)).rejects.toThrow('did not match')
    expect(existsSync(join(home, 'skills', 'example'))).toBe(false)
    expect(readdirSync(home)).toEqual(['skills'])
  })
})

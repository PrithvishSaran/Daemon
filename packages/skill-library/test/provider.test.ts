import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forSession, LibraryProvider, matches, projectOf, RANK, readLibrary } from '../src/provider.ts'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

function library(): { dir: string, add: (name: string, body: string, scope?: object) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-library-'))
  dirs.push(dir)
  return {
    dir,
    add: (name, body, scope = {}) => {
      mkdirSync(join(dir, name), { recursive: true })
      writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "About ${name}."\n---\n\n${body}\n`)
      writeFileSync(join(dir, name, 'meta.json'), JSON.stringify({ description: `About ${name}.`, scope, revision: 1, entryId: 'e' }))
    },
  }
}

describe('the skill library provider', () => {
  it('lists active skills at its rank and loads their bodies', async () => {
    const lib = library()
    lib.add('sandboxed-node-tests', 'Use baton_run.')
    mkdirSync(join(lib.dir, 'Not A Skill'))
    mkdirSync(join(lib.dir, '.git'))
    const provider = new LibraryProvider({ dir: lib.dir, taskClass: null })
    const [candidate] = await provider.list({ cwd: lib.dir })
    expect(candidate).toMatchObject({ name: 'sandboxed-node-tests', description: 'About sandboxed-node-tests.', rank: RANK, provider: 'daemon-library', invocation: { modelInvocable: true, userInvocable: false } })
    expect(await provider.get(candidate!, {})).toMatchObject({ content: 'Use baton_run.' })
  })

  it('a skill admitted while a session runs is not in that session\'s view, and is in the next one\'s', async () => {
    const lib = library()
    lib.add('first', 'one')
    const provider = new LibraryProvider({ dir: lib.dir, taskClass: 'campaign' })
    const running = { scope: { id: 'leg-1-session' } }
    expect((await provider.list(running)).map(s => s.name)).toEqual(['first'])
    lib.add('second', 'two')
    lib.add('first', 'one, refined')
    expect((await provider.list(running)).map(s => s.name)).toEqual(['first'])
    expect(await provider.get((await provider.list(running))[0]!, running)).toMatchObject({ content: 'one' })
    const next = { scope: { id: 'leg-2-session' } }
    expect((await provider.list(next)).map(s => s.name).sort()).toEqual(['first', 'second'])
    expect(await provider.get((await provider.list(next)).find(s => s.name === 'first')!, next)).toMatchObject({ content: 'one, refined' })
    // A worker leg is its own process: a fresh provider is the next leg.
    expect((await new LibraryProvider({ dir: lib.dir, taskClass: 'campaign' }).list({})).length).toBe(2)
  })

  it('filters by scope: project folder of the git root, and the process\'s Ticket class', async () => {
    const lib = library()
    lib.add('web-only', 'x', { projects: ['web*'] })
    lib.add('campaign-only', 'y', { taskClasses: ['campaign'] })
    const repo = join(lib.dir, '..', `webshop-${Date.now()}`)
    mkdirSync(join(repo, '.git', 'x'), { recursive: true })
    mkdirSync(join(repo, 'src'), { recursive: true })
    dirs.push(repo)
    expect(projectOf(join(repo, 'src'))).toBe(repo.split(/[\\/]/).at(-1))
    expect((await new LibraryProvider({ dir: lib.dir, taskClass: 'task' }).list({ cwd: join(repo, 'src') })).map(s => s.name)).toEqual(['web-only'])
    expect((await new LibraryProvider({ dir: lib.dir, taskClass: 'campaign' }).list({ cwd: tmpdir() })).map(s => s.name)).toEqual(['campaign-only'])
    // A background Ticket's worktree is `work`; its site is its project.
    const work = join(lib.dir, '..', `t-${Date.now()}`, 'work')
    mkdirSync(join(work, '.git'), { recursive: true })
    dirs.push(join(work, '..'))
    expect((await new LibraryProvider({ dir: lib.dir, taskClass: 'task' }).list({ cwd: work })).map(s => s.name)).toEqual([])
    expect((await new LibraryProvider({ dir: lib.dir, taskClass: 'task', site: 'webshop' }).list({ cwd: work })).map(s => s.name)).toEqual(['web-only'])
    expect(matches({}, null, null)).toBe(true)
    expect(matches({ taskClasses: ['quick'] }, 'x', null)).toBe(false)
  })

  it('requires an explicit site, rechecks the scope on load and isolates broken metadata', async () => {
    const lib = library()
    lib.add('only-on-shop', 'Shop playbook', { sites: ['shop'] })
    lib.add('other', 'Bad scope', { projects: 7 })
    const shop = new LibraryProvider({ dir: lib.dir, taskClass: 'campaign', site: 'shop' })
    const [candidate] = await shop.list({})
    expect(candidate?.name).toBe('only-on-shop')
    expect(await shop.list({})).toHaveLength(1)
    const other = new LibraryProvider({ dir: lib.dir, taskClass: 'campaign' })
    expect(await other.list({ cwd: 'shop' })).toEqual([])
    expect(await other.get(candidate!, {})).toBeUndefined()
    expect(matches({ sites: ['shop'] }, 'shop', 'campaign', 'blog')).toBe(false)
  })

  it('an Evolve variant in rollout reaches about its share of sessions, each session keeping one version', async () => {
    const lib = library()
    lib.add('run-tests', 'parent body')
    writeFileSync(join(lib.dir, 'run-tests', 'variant.json'), JSON.stringify({ variantId: 'v1', share: 0.3, body: 'variant body' }))
    const librarySnapshot = await readLibrary(lib.dir)
    const bodies = Array.from({ length: 400 }, (_, i) => forSession(librarySnapshot, `session-${i}`).skills.get('run-tests')!.body)
    const served = bodies.filter(b => b === 'variant body').length
    expect(served).toBeGreaterThan(80)
    expect(served).toBeLessThan(160)
    const provider = new LibraryProvider({ dir: lib.dir, taskClass: null })
    const session = { scope: { id: 'session-7' } }
    const [candidate] = await provider.list(session)
    const first = (await provider.get(candidate!, session))!.content
    writeFileSync(join(lib.dir, 'run-tests', 'variant.json'), JSON.stringify({ variantId: 'v1', share: first === 'variant body' ? 0 : 1, body: 'variant body' }))
    expect((await provider.get(candidate!, session))!.content).toBe(first)
    expect(forSession(await readLibrary(lib.dir), 'session-7').skills.get('run-tests')!.body).not.toBe(first)
  })
})

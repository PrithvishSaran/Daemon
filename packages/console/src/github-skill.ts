import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { skillName } from '@daemon/contract'

/** Only accept a commit-pinned manifest for an agent-initiated installation. */
export function isPinnedManifest(link: string): boolean {
  if (!URL.canParse(link) || new URL(link).href !== link) return false
  return /^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/blob\/[0-9a-f]{40}\/(?:[^?#\s]+\/)?SKILL\.md$/.test(link)
}

const MAX_BYTES = 16 * 1024 * 1024
const MAX_FILES = 128
const SHA = /^[0-9a-f]{40}$/

interface Entry { path: string, type: string, mode: string, size: number, sha: string }

function checkPath(path: string): void {
  for (const part of path.split('/')) {
    if (!part || /[\\:*?"<>|\x00-\x1f\x7f]|[. ]$/.test(part) ||
        /^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
      throw new Error('Unsupported file name in GitHub skill')
    }
  }
}

function source(link: string) {
  const u = new URL(link)
  const raw = u.host === 'raw.githubusercontent.com'
  if (u.protocol !== 'https:' || u.username || u.password || (!raw && u.host !== 'github.com')) {
    throw new Error('Use a public HTTPS GitHub repository, folder or SKILL.md link')
  }
  const [owner, repository, ...rest] = u.pathname.slice(1).replace(/\/+$/, '').split('/').map(decodeURIComponent)
  const repo = repository?.replace(/\.git$/, '')
  if (!owner || !repo || !/^[\w-]+$/.test(owner) || !/^[\w.-]+$/.test(repo) || /^\.+$/.test(repo)) {
    throw new Error('Expected github.com/OWNER/REPO')
  }
  const kind = raw ? 'blob' : rest.shift()
  const ref = kind ? rest.shift() : 'HEAD'
  if (!ref || ref === '.' || ref === '..' || (kind && kind !== 'tree' && kind !== 'blob') || (kind === 'blob' && rest.pop() !== 'SKILL.md')) {
    throw new Error('Link to a repository, a tree folder or its SKILL.md file')
  }
  const folder = rest.join('/')
  if (folder) checkPath(folder)
  return { repo: owner + '/' + repo, ref, folder, exact: kind === 'blob' }
}

async function bytes(url: string, limit: number, signal: AbortSignal, accept?: string) {
  const response = await fetch(url, { redirect: 'error', signal, headers: accept ? { accept } : {} })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('GitHub returned HTTP ' + response.status + '. Check the public URL, revision and API rate limit.')
  }
  const parts: Uint8Array[] = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > limit) throw new Error('GitHub response exceeded the download limit')
    parts.push(chunk)
  }
  return Buffer.concat(parts, total)
}

/** Install exactly one immutable GitHub directory. Never run its contents or replace an existing skill. */
export async function installGitHubSkill(link: string, home: string, preview: boolean) {
  const { repo, ref, folder, exact } = source(link)
  const signal = AbortSignal.timeout(90_000)
  const api = 'https://api.github.com/repos/' + repo
  const commit = SHA.test(ref) ? ref : (await bytes(api + '/commits/' + encodeURIComponent(ref), 128, signal, 'application/vnd.github.sha')).toString().trim()
  if (!SHA.test(commit)) throw new Error('GitHub did not resolve a commit')
  const tree = JSON.parse((await bytes(api + '/git/trees/' + commit + '?recursive=1', MAX_BYTES, signal)).toString()) as { tree: Entry[], truncated: boolean }
  if (tree.truncated || !Array.isArray(tree.tree)) throw new Error('GitHub returned an incomplete repository tree')
  let prefix = folder ? folder + '/' : ''
  const candidates = tree.tree.filter(e => e.path.startsWith(prefix) && /(^|\/)SKILL\.md$/.test(e.path))
  if (!candidates.length) throw new Error('No SKILL.md found in the selected folder')
  if (!candidates.some(e => e.path === prefix + 'SKILL.md')) {
    if (exact) throw new Error('No SKILL.md at the requested file path')
    if (candidates.length !== 1) throw new Error('Choose a single GitHub folder. Found ' + candidates.slice(0, 12).map(e => JSON.stringify(e.path)).join(', '))
    prefix = candidates[0]!.path.slice(0, -'SKILL.md'.length)
  }
  const files = tree.tree.filter(e => e.path.startsWith(prefix) && e.type !== 'tree')
  if (files.length > MAX_FILES) throw new Error('Skill exceeds 128 files')
  let total = 0
  const names = new Set<string>()
  for (const file of files) {
    checkPath(file.path)
    const key = file.path.normalize().toLowerCase()
    if (names.has(key) || file.type !== 'blob' || !['100644', '100755'].includes(file.mode) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || !SHA.test(file.sha)) {
      throw new Error('Expected unique regular files. Links and submodules are unsupported.')
    }
    names.add(key)
    total += file.size
  }
  if (total > MAX_BYTES) throw new Error('Skill exceeds 16 MiB')
  const manifest = files.find(e => e.path === prefix + 'SKILL.md')
  if (!manifest || manifest.size > 256 * 1024) throw new Error('Expected a SKILL.md of at most 256 KiB')
  const download = async (entry: Entry) => {
    const path = entry.path.split('/').map(encodeURIComponent).join('/')
    const data = await bytes('https://raw.githubusercontent.com/' + repo + '/' + commit + '/' + path, entry.size, signal)
    const sha = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex')
    if (data.length !== entry.size || sha !== entry.sha) throw new Error('Downloaded bytes did not match the GitHub tree')
    return data
  }
  const body = await download(manifest)
  const name = skillName(body)
  checkPath(name)
  const root = join(home, 'skills')
  const dest = join(root, name)
  const pinned = 'https://github.com/' + repo + '/blob/' + commit + '/' + manifest.path.split('/').map(encodeURIComponent).join('/')
  const result = { name, dest, pinned, files: files.map(e => e.path.slice(prefix.length)), bytes: total }
  if (preview) return result
  const checkFree = async () => {
    for (const path of [dest, dest + '.md']) {
      const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (existing) throw new Error('Already exists: ' + path)
    }
  }
  await checkFree()
  await mkdir(root, { recursive: true })
  const stage = await mkdtemp(join(home, '.skill-'))
  try {
    // Wait for every writer to finish before cleaning up a failed batch on Windows.
    for (let i = 0; i < files.length; i += 4) {
      const batch = await Promise.allSettled(files.slice(i, i + 4).map(async entry => {
        const path = join(stage, entry.path.slice(prefix.length))
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, entry === manifest ? body : await download(entry), { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 })
      }))
      for (const result of batch) if (result.status === 'rejected') throw result.reason
    }
    await checkFree()
    await rename(stage, dest)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
  return result
}

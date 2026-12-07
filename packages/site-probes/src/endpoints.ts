import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * What a site points at outside itself, read from files only, nothing run: its GitHub
 * remote and default branch (`ci`), and a public URL it declares (`cert`, `up`). A site that
 * declares nothing gets none of those starter watches.
 */

export interface Endpoints {
  readonly github: { readonly repo: string, readonly branch: string } | null
  readonly url: string | null
}

export function measureEndpoints(folder: string): Endpoints {
  return { github: githubRemote(folder), url: declaredUrl(folder) }
}

function gitDir(folder: string): string | null {
  const dot = join(folder, '.git')
  if (!existsSync(dot)) return null
  if (statSync(dot).isDirectory()) return dot
  // A worktree or submodule: `.git` is a file naming the real folder.
  const m = /^gitdir:\s*(.+)$/m.exec(read(dot) ?? '')
  return m ? m[1]!.trim() : null
}

function githubRemote(folder: string): Endpoints['github'] {
  const dir = gitDir(folder)
  if (dir === null) return null
  const config = read(join(dir, 'config')) ?? ''
  const section = /\[remote "origin"\]([^[]*)/.exec(config)?.[1] ?? ''
  const url = /^\s*url\s*=\s*(.+)$/m.exec(section)?.[1]?.trim() ?? ''
  const repo = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1]
  if (repo === undefined) return null
  // `origin/HEAD` names the default branch once fetched; else the usual names, else none.
  const head = /^ref: refs\/remotes\/origin\/(.+)$/m.exec(read(join(dir, 'refs', 'remotes', 'origin', 'HEAD')) ?? '')?.[1]?.trim()
  const branch = head ?? ['main', 'master'].find(b => existsSync(join(dir, 'refs', 'remotes', 'origin', b)) || packed(dir, b))
  return branch === undefined ? null : { repo, branch }
}

function packed(dir: string, branch: string): boolean {
  return (read(join(dir, 'packed-refs')) ?? '').split('\n').some(l => l.endsWith(` refs/remotes/origin/${branch}`))
}

/** `package.json` `homepage`, a GitHub Pages `CNAME`, or a Fly.io `app`: https only, no localhost. */
function declaredUrl(folder: string): string | null {
  const pkg = read(join(folder, 'package.json'))
  if (pkg !== null) {
    try {
      const homepage = (JSON.parse(pkg) as { homepage?: unknown }).homepage
      if (typeof homepage === 'string' && publicHttps(homepage)) return new URL(homepage).toString()
    } catch {
      // Not JSON: the site probe reports that.
    }
  }
  const cname = read(join(folder, 'CNAME'))?.trim().split(/\s+/)[0]
  if (cname && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cname)) return `https://${cname}/`
  const fly = /^app\s*=\s*["']([a-z0-9-]+)["']/m.exec(read(join(folder, 'fly.toml')) ?? '')?.[1]
  if (fly !== undefined) return `https://${fly}.fly.dev/`
  return null
}

function publicHttps(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(url.hostname) && url.hostname.includes('.')
  } catch {
    return false
  }
}

function read(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

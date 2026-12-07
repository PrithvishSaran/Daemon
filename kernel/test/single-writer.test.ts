import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The kernel is the only os.db writer. Any source file outside `kernel/src/db/open-writer.ts`
 * that constructs a `DatabaseSync` without `readOnly: true` fails the suite.
 */

const REPO = join(import.meta.dirname, '..', '..')
const ALLOWED_WRITER = 'kernel/src/db/open-writer.ts'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'test' ? [] : sourceFiles(path)
    return /\.(ts|mts|js|mjs)$/.test(entry.name) ? [path] : []
  })
}

describe('single writer', () => {
  it('only the kernel opens os.db read-write', () => {
    const roots = ['kernel/src', 'supervisor/src', 'hands-daemon/src', ...readdirSync(join(REPO, 'packages')).map(p => `packages/${p}/src`)]
    const offenders: string[] = []
    for (const root of roots) {
      let files: string[]
      try { files = sourceFiles(join(REPO, root)) } catch { continue }
      for (const file of files) {
        const rel = relative(REPO, file).replaceAll('\\', '/')
        const text = readFileSync(file, 'utf8')
        for (const call of text.matchAll(/new DatabaseSync\(([^)]*)\)/g)) {
          if (rel !== ALLOWED_WRITER && !/readOnly:\s*true/.test(call[1]!)) offenders.push(`${rel}: ${call[0]}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})

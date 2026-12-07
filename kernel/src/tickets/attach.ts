import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

/**
 * Which owner folders a Ticket may attach: an existing folder, named by absolute path, inside
 * a Policy `tickets.attachRoots` root, and neither inside nor around daemon's own homes (os.db,
 * credentials, the hands world). The worker never gets the folder itself, only a copy.
 */

export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** The folder's real path, or why it may not be attached. */
export function checkAttach(folder: string, roots: readonly string[], forbidden: readonly string[]): { path: string } | { refused: string } {
  if (!isAbsolute(folder)) return { refused: `${folder} is not an absolute path` }
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return { refused: `${folder} is not an existing folder` }
  // Resolve junctions and links first, so a link inside a root cannot point outside it.
  const path = realpathSync.native(resolve(folder))
  if (roots.length === 0) return { refused: 'attaching folders is off; add a root to Policy tickets.attachRoots' }
  if (!roots.some(root => existsSync(root) && within(realpathSync.native(resolve(root)), path))) {
    return { refused: `${folder} is not inside a Policy tickets.attachRoots root (${roots.join(', ')})` }
  }
  const clash = forbidden.find(f => existsSync(f) && (within(realpathSync.native(f), path) || within(path, realpathSync.native(f))))
  if (clash) return { refused: `${folder} overlaps daemon's own folder ${clash}` }
  return { path }
}

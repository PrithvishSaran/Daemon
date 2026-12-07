import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Deletes a folder without ever following a link inside it. A pnpm `node_modules` holds symlinks
 * (and, on Windows, junctions) into other trees, such as the harness beside it; a recursive delete
 * that follows one empties the tree it points at. Node's `lstat` reports a junction as a symbolic
 * link, so each link is removed as the link itself.
 */
export function removeTree(path: string): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) return removeLink(path)
  if (!stat.isDirectory()) return unlinkSync(path)
  for (const name of readdirSync(path)) removeTree(join(path, name))
  rmdirSync(path)
}

/** A file symlink goes with `unlink`; a directory symlink or junction on Windows needs `rmdir`, which removes only the link. */
function removeLink(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EISDIR') throw error
    rmdirSync(path)
  }
}

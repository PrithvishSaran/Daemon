import { install, backupDatabase } from './install.ts'
import type { Layout } from './layout.ts'
import { readRelease, updateRelease } from './release.ts'
import { UserError, probe, run, say, step } from './run.ts'
import { start, stop } from './service.ts'

/**
 * `daemon update`: newer daemon code (and the harness it pins), keeping everything in daemon's home.
 * An install from a release archive takes the newest GitHub release; a git checkout pulls its
 * upstream branch, and one with local changes (or no upstream branch) is refused: update it with git.
 */
export async function update(l: Layout): Promise<void> {
  const release = readRelease(l.repo)
  if (release !== null) return updateRelease(l, release, { stop, backup: backupDatabase, start: () => start(l) })
  const upstream = probe('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], l.repo)
  if (!upstream.ok) throw new UserError('This checkout has no upstream branch to update from. Pull the changes with git, then run `daemon install`.')
  if (probe('git', ['status', '--porcelain', '--untracked-files=no'], l.repo).out !== '') {
    throw new UserError('This checkout has local changes; commit or stash them first (or pull yourself and run `daemon install`).')
  }
  step(`Checking ${upstream.out} for updates`)
  run('git', ['fetch', '--quiet'], { cwd: l.repo })
  if (probe('git', ['rev-list', '--count', 'HEAD..@{u}'], l.repo).out === '0') {
    say('daemon is up to date.')
    return
  }
  const wasRunning = await stop()
  const backup = backupDatabase()
  if (backup) say(`Backed up daemon's database to ${backup}`)
  run('git', ['merge', '--ff-only', '--quiet', '@{u}'], { cwd: l.repo })
  try {
    install(l)
  } catch (error) {
    if (backup) say(`The update did not finish. Your data is untouched in daemon's home; the pre-update database copy is in ${backup}.`)
    throw error
  }
  say(`\ndaemon updated to ${probe('git', ['rev-parse', '--short', 'HEAD'], l.repo).out}.`)
  if (wasRunning) await start(l)
}

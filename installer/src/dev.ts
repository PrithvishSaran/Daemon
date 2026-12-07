import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Layout, patchesDir } from './layout.ts'
import { UserError, probe, run, say } from './run.ts'

/**
 * `daemon dev export-harness`: after committing harness changes in your own checkout, turn every
 * commit since the pin into `harness/patches` (what installs apply). `--pin <commit>` moves the pin
 * to a newer upstream commit first; your branch must be rebased onto it.
 */
export function exportHarness(l: Layout, newPin?: string): void {
  const pin = newPin ?? l.pin.commit
  if (!probe('git', ['merge-base', '--is-ancestor', pin, 'HEAD'], l.harness).ok) {
    throw new UserError(`${pin.slice(0, 10)} is not an ancestor of the harness HEAD; rebase your harness branch onto it first.`)
  }
  const dir = patchesDir(l.repo)
  for (const file of readdirSync(dir).filter(f => f.endsWith('.patch'))) rmSync(join(dir, file))
  run('git', ['format-patch', '--zero-commit', '--no-signature', '--quiet', '-o', dir, `${pin}..HEAD`], { cwd: l.harness })
  // Installs apply these as "daemon"; a personal author line has no reason to travel with them.
  const files = readdirSync(dir).filter(f => f.endsWith('.patch'))
  for (const file of files) {
    const path = join(dir, file)
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^From: .*$/m, 'From: daemon <daemon@localhost>'))
  }
  if (newPin) {
    const full = probe('git', ['rev-parse', pin], l.harness).out
    const pinFile = join(l.repo, 'harness', 'harness.json')
    writeFileSync(pinFile, `${JSON.stringify({ ...l.pin, commit: full }, null, 2)}\n`)
  }
  say(`Wrote ${files.length} patches to ${dir}${newPin ? ` and pinned ${pin.slice(0, 10)}` : ''}. Commit them with your daemon change.`)
}

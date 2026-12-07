import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RELEASE_MARKER, buildHarness, harnessState, syncHarness, wanted } from './harness.ts'
import type { Layout } from './layout.ts'
import { ARCHIVE, CHECKSUM, RELEASE_FILE, type ReleaseInfo, tarCommand } from './release.ts'
import { UserError, probe, run, say, step } from './run.ts'
import { ensurePnpm, requireGit } from './toolchain.ts'
import { removeTree } from './tree.ts'

/**
 * `daemon dev pack`: the release archive. It holds this repo at HEAD (committed work only) and the
 * harness at the pin with `harness/patches` applied, plus the harness's build output, which is the
 * same on every platform. Each platform's native packages come from npm when the archive installs,
 * so one archive serves Windows and Linux alike.
 */

/** Build output in the harness that git ignores and an install needs: every package's `lib/`, and the web app. */
export function isBuildOutput(path: string): boolean {
  return !path.includes('node_modules/') && (path.endsWith('/lib/') || path === 'apps/web/dist/')
}

/**
 * Files git keeps as symlinks (the harness's `CLAUDE.md` -> `AGENTS.md`, test fixtures). Windows'
 * tar cannot create a symlink without admin rights, so they stay out of the archive; none is needed
 * to run daemon.
 */
function symlinks(cwd: string): string[] {
  return run('git', ['ls-files', '-s'], { cwd, capture: true }).split('\n').filter(line => line.startsWith('120000 ')).map(line => line.split('\t')[1]!)
}

export function pack(l: Layout, options: { out: string, version?: string, repository?: string }): string {
  requireGit(l.repo)
  const repository = options.repository ?? process.env.GITHUB_REPOSITORY
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new UserError('Name the GitHub repository updates come from: --repository <owner>/<name>.')
  if (probe('git', ['status', '--porcelain', '--untracked-files=no'], l.repo).out !== '') say('Note: uncommitted changes are left out; the archive holds HEAD.')
  ensurePnpm(l)
  if (harnessState(l) === 'developer') throw new UserError(`${l.harness} is your own checkout; pack from an installer-made harness (set DAEMON_HARNESS to an empty folder).`)
  syncHarness(l)
  buildHarness(l, false)
  const version = options.version ?? probe('git', ['describe', '--tags', '--always'], l.repo).out
  const info: ReleaseInfo = { version, repository, harness: wanted(l) }

  const staging = mkdtempSync(join(tmpdir(), 'daemon-pack-'))
  try {
    step(`Packing daemon ${version}`)
    for (const [cwd, name] of [[l.repo, 'daemon'], [l.harness, 'deepseek-harness']] as const) {
      const tar = join(staging, `${name}.tar`)
      run('git', ['archive', '--format=tar', `--prefix=${name}/`, '-o', tar, 'HEAD', '--', '.', ...symlinks(cwd).map(p => `:(exclude,literal)${p}`)], { cwd })
      run(tarCommand(), ['-xf', tar, '-C', staging], { cwd: staging })
      removeTree(tar)
    }
    const outputs = run('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: l.harness, capture: true })
      .split('\n').map(p => p.trim()).filter(isBuildOutput)
    if (!outputs.includes('apps/web/dist/')) throw new UserError('The harness web app is not built (apps/web/dist); run `daemon install --rebuild` first.')
    for (const path of outputs) cpSync(join(l.harness, path), join(staging, 'deepseek-harness', path), { recursive: true, verbatimSymlinks: true })
    writeFileSync(join(staging, 'deepseek-harness', RELEASE_MARKER), JSON.stringify(info.harness, null, 2))
    writeFileSync(join(staging, 'daemon', RELEASE_FILE), `${JSON.stringify(info, null, 2)}\n`)

    mkdirSync(options.out, { recursive: true })
    const archive = join(options.out, ARCHIVE)
    run(tarCommand(), ['-czf', archive, '-C', staging, 'daemon', 'deepseek-harness'], { cwd: staging })
    const sha = createHash('sha256').update(readFileSync(archive)).digest('hex')
    writeFileSync(join(options.out, CHECKSUM), `${sha}  ${ARCHIVE}\n`)
    copyFileSync(join(staging, 'daemon', RELEASE_FILE), join(options.out, RELEASE_FILE))
    // The one-line installers, published beside the archive with this repository filled in.
    for (const script of ['get.ps1', 'get.sh']) {
      const source = join(staging, 'daemon', script)
      if (existsSync(source)) writeFileSync(join(options.out, script), readFileSync(source, 'utf8').replaceAll('__DAEMON_REPOSITORY__', repository))
    }
    say(`\n${archive} (${outputs.length} build folders), ${CHECKSUM} and ${RELEASE_FILE} are in ${options.out}.`)
    return archive
  } finally {
    removeTree(staging)
  }
}

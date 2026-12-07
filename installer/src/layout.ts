import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultHarnessDir } from '../../packages/contract/src/paths.ts'

/**
 * Where an install lives. The prefix holds this repo and the harness side by side (the workspace's
 * `link:` dependencies need that), plus `.tools/` for what the installer fetched itself.
 */
export interface Layout {
  readonly repo: string
  readonly prefix: string
  readonly harness: string
  readonly tools: string
  readonly pin: HarnessPin
}

/** `harness/harness.json`: the upstream commit daemon is tested on; `harness/patches` go on top of it. */
export interface HarnessPin {
  readonly repository: string
  readonly commit: string
  readonly pnpm: string
}

export const REPO = join(import.meta.dirname, '..', '..')

export function layout(env: NodeJS.ProcessEnv = process.env): Layout {
  const prefix = join(REPO, '..')
  return {
    repo: REPO,
    prefix,
    harness: defaultHarnessDir(env),
    tools: join(prefix, '.tools'),
    pin: JSON.parse(readFileSync(join(REPO, 'harness', 'harness.json'), 'utf8')) as HarnessPin,
  }
}

export function patchesDir(repo: string): string {
  return join(repo, 'harness', 'patches')
}

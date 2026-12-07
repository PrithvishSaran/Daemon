import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DaemonPaths, resolvePaths } from '@daemon/contract'
import { afterEach } from 'vitest'

/** A fresh daemon home per test, removed afterwards. */
export function tempHome(): DaemonPaths {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-test-'))
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return resolvePaths({ DAEMON_HOME: dir })
}

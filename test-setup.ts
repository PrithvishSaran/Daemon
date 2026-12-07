import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const major = Number(process.versions.node.split('.')[0])
if (major < 24) {
  throw new Error(`daemon needs Node >= 24 (node:sqlite, type stripping); this is ${process.version}. Put a Node 24 first on PATH.`)
}

// No test may ever reach the real ~/.daemon, ~/.dsh or the owner's Codex logs: anything that falls back
// to a default home lands in a throwaway directory instead.
const throwaway = mkdtempSync(join(tmpdir(), 'daemon-default-home-'))
process.env.DAEMON_HOME = throwaway
process.env.DSH_HOME = throwaway
process.env.DAEMON_CODEX_HOME = throwaway

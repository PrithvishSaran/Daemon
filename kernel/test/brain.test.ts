import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { NotBrainError, assertMayRun } from '../src/brain/deployment.ts'
import { sealForJoin, startKernel } from '../src/kernel.ts'
import { tempHome } from './helpers.ts'

const SITE_YAML = `role: site
site:
  name: laptop
  brain: https://link.example.test
  deployment: d-1
  epochSeen: 1
`

describe('the role and the seal (tests 1, 2)', () => {
  it('a local-only install gets a deployment at epoch 1 and runs as before', async () => {
    const paths = tempHome()
    const kernel = await startKernel({ paths })
    await kernel.stop()
    const db = new DatabaseSync(paths.dbPath, { readOnly: true })
    const row = db.prepare('SELECT epoch, sealed_at, time_zone FROM deployment').get()!
    db.close()
    expect(row).toMatchObject({ epoch: 1, sealed_at: null })
    expect(String(row.time_zone)).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  it('a site never opens os.db: the kernel refuses before anything', async () => {
    const paths = tempHome()
    const { mkdirSync } = await import('node:fs')
    mkdirSync(paths.osHome, { recursive: true })
    writeFileSync(paths.installYaml, SITE_YAML)
    await expect(startKernel({ paths })).rejects.toBeInstanceOf(NotBrainError)
    expect(existsSync(paths.dbPath)).toBe(false)
    expect(() => assertMayRun(paths)).toThrow(/site "laptop"/)
  })

  it('a sealed os.db does not start, and is left byte-identical', async () => {
    const paths = tempHome()
    const kernel = await startKernel({ paths })
    await kernel.stop()
    expect(sealForJoin(paths, 'test')).toBe('sealed')
    expect(sealForJoin(paths, 'test')).toBe('already')
    const before = readFileSync(paths.dbPath)
    expect(() => assertMayRun(paths)).toThrow(/handed on to epoch 2/)
    await expect(startKernel({ paths })).rejects.toBeInstanceOf(NotBrainError)
    expect(readFileSync(paths.dbPath).equals(before)).toBe(true)
  })

  it('a missing os.db has nothing to seal', () => {
    expect(sealForJoin(tempHome(), 'test')).toBe('none')
  })
})

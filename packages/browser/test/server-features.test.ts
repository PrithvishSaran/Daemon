import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { serverFeatures } from '../src/server-features.ts'

const none = () => false

describe('serverFeatures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-features-'))
  const yaml = (text: string | null) => {
    const file = join(dir, `${Math.random()}.yaml`)
    if (text !== null) writeFileSync(file, text)
    return { installYaml: file, handsRoot: join(dir, 'hands') }
  }

  it('a PC install with no install.yaml has none of them', () => {
    expect(serverFeatures(yaml(null), { cloudChrome: false, desk: false }, none)).toEqual({ link: false, cloudChrome: false, desk: false, workerAccount: false })
  })

  it('a brain with a link listener accepts other computers', () => {
    expect(serverFeatures(yaml('role: brain\nbrain:\n  link: 127.0.0.1:4100\n'), { cloudChrome: true, desk: true }, none))
      .toEqual({ link: true, cloudChrome: true, desk: true, workerAccount: false })
  })

  it('counts the worker account only when this install\'s workers live in its folder', () => {
    const root = process.platform === 'win32' ? String.raw`C:\ProgramData\dsh-hands` : '/var/lib/dsh-hands'
    expect(serverFeatures(yaml(null), { cloudChrome: false, desk: false }, () => true).workerAccount).toBe(false)
    expect(serverFeatures({ ...yaml(null), handsRoot: root }, { cloudChrome: false, desk: false }, () => true).workerAccount).toBe(true)
  })

  it('a site, or a broken install.yaml, offers no link', () => {
    expect(serverFeatures(yaml('role: site\n'), { cloudChrome: false, desk: false }, none).link).toBe(false)
    expect(serverFeatures(yaml('role: [\n'), { cloudChrome: false, desk: false }, none).link).toBe(false)
  })
})

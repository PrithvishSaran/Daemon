import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resultFiles } from '../src/tickets/result-files.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-results-'))
  dirs.push(dir)
  const workDir = join(dir, 'work')
  mkdirSync(workDir)
  return { workDir, outDir: join(dir, 'results'), base: { ticketId: '01a1-t', title: 'Build a habit board!', attached: null, local: true } }
}

describe('what a delivered Ticket made goes out with its result', () => {
  it('work done from scratch on this machine is attached as one zip named after the Ticket', () => {
    const { workDir, outDir, base } = setup()
    writeFileSync(join(workDir, 'index.html'), '<h1>habits</h1>')
    mkdirSync(join(workDir, 'notes'))
    writeFileSync(join(workDir, 'notes', 'shot.txt'), 'screenshot notes')
    const files = resultFiles({ ...base, workDir, outDir })
    expect(files.note).toBe('Build-a-habit-board.zip attached (2 files)')
    expect(files.attachments).toHaveLength(1)
    expect(files.attachments[0]!.name).toBe('Build-a-habit-board.zip')
    expect(readFileSync(files.attachments[0]!.path).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  })

  it('nothing for an attached folder (its result is a branch or a patch), another machine, or an empty folder', () => {
    const { workDir, outDir, base } = setup()
    writeFileSync(join(workDir, 'a.txt'), 'a')
    expect(resultFiles({ ...base, attached: 'C:\\repo', workDir, outDir })).toEqual({ attachments: [], note: null })
    expect(resultFiles({ ...base, local: false, workDir, outDir })).toEqual({ attachments: [], note: null })
    const empty = setup()
    expect(resultFiles({ ...empty.base, workDir: empty.workDir, outDir: empty.outDir })).toEqual({ attachments: [], note: null })
    expect(existsSync(outDir)).toBe(false)
  })

  it('too big to attach: the result says where to download it instead', () => {
    const { workDir, outDir, base } = setup()
    writeFileSync(join(workDir, 'noise.bin'), randomBytes(9 * 1_048_576))
    const files = resultFiles({ ...base, workDir, outDir })
    expect(files.attachments).toEqual([])
    expect(files.note).toMatch(/too big to attach; download them from the Runs page/)
  })
})

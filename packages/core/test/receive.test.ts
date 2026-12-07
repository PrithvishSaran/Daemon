import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { receiveFiles, safeName } from '../src/receive.ts'

describe('files received with a chat message', () => {
  it('names are leaves safe on every platform', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd')
    expect(safeName('C:\\Users\\me\\report.pdf')).toBe('report.pdf')
    expect(safeName('a<b>:c?.txt')).toBe('a_b__c_.txt')
    expect(safeName('con.txt')).toBe('_con.txt')
    expect(safeName('...')).toBe('file')
  })

  it('two files of one name are both kept; a failed download leaves no empty folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-recv-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const ok = (async () => new Response('x')) as typeof fetch
    const files = await receiveFiles({
      dir, folder: 'm1', hosts: ['files.test'], maxBytes: 100, fetchImpl: ok,
      files: [{ name: 'a.txt', bytes: 1, url: 'https://files.test/1' }, { name: 'A.txt', bytes: 1, url: 'https://files.test/2' }],
    })
    expect(files.map(f => f.path)).toEqual([join(dir, 'm1', 'a.txt'), join(dir, 'm1', 'A-2.txt')])
    expect(readFileSync(files[1]!.path!, 'utf8')).toBe('x')

    const down = (async () => new Response('gone', { status: 404 })) as typeof fetch
    const failed = await receiveFiles({ dir, folder: 'm2', hosts: ['files.test'], maxBytes: 100, fetchImpl: down, files: [{ name: 'b.txt', bytes: 1, url: 'https://files.test/3' }] })
    expect(failed).toEqual([{ name: 'b.txt', bytes: 1, note: 'not saved: HTTP 404' }])
    expect(existsSync(join(dir, 'm2'))).toBe(false)
  })
})

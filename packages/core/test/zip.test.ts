import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { ZipTooLarge, zipFolder } from '../src/zip.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-zip-'))
  dirs.push(dir)
  return dir
}

/** Reads a zip through its central directory, the way unzip tools do. */
function unzip(bytes: Buffer): Map<string, Buffer> {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = bytes.readUInt16LE(end + 10)
  let at = bytes.readUInt32LE(end + 16)
  const out = new Map<string, Buffer>()
  for (let i = 0; i < count; i++) {
    expect(bytes.readUInt32LE(at)).toBe(0x02014b50)
    const method = bytes.readUInt16LE(at + 10)
    const crc = bytes.readUInt32LE(at + 16)
    const size = bytes.readUInt32LE(at + 20)
    const nameLength = bytes.readUInt16LE(at + 28)
    const local = bytes.readUInt32LE(at + 42)
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
    const body = bytes.subarray(start, start + size)
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body)
    expect(crc32(data)).toBe(crc)
    out.set(name, data)
    at += 46 + nameLength
  }
  return out
}

describe('zipFolder', () => {
  it('packs every file under the folder with forward-slash names, leaving out .git, node_modules and links', () => {
    const dir = folder()
    mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
    mkdirSync(join(dir, '.git'))
    mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), '# habit board\n'.repeat(50))
    writeFileSync(join(dir, 'src', 'deep', 'app.js'), 'console.log("hi")\n')
    writeFileSync(join(dir, 'src', 'ünïcode name.txt'), 'x')
    writeFileSync(join(dir, 'empty.txt'), '')
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, 'node_modules', 'x', 'i.js'), 'module.exports = 1\n')
    try {
      symlinkSync(join(dir, 'README.md'), join(dir, 'link.md'))
    } catch {}
    const zip = zipFolder(dir, { maxBytes: 1_000_000 })
    const files = unzip(zip.bytes)
    expect([...files.keys()].sort()).toEqual(['README.md', 'empty.txt', 'src/deep/app.js', 'src/ünïcode name.txt'])
    expect(files.get('README.md')!.toString()).toBe('# habit board\n'.repeat(50))
    expect(files.get('empty.txt')!.length).toBe(0)
    expect(zip.files).toBe(4)
    expect(zip.skipped).toEqual(expect.arrayContaining(['.git/', 'node_modules/']))
  })

  it('refuses a folder over its size cap', () => {
    const dir = folder()
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(2048))
    expect(() => zipFolder(dir, { maxBytes: 1024 })).toThrow(ZipTooLarge)
  })

  it('leaves out the files `skip` names, and they do not count toward the cap', () => {
    const dir = folder()
    writeFileSync(join(dir, 'sent.pdf'), Buffer.alloc(2048))
    writeFileSync(join(dir, 'summary.md'), '# summary\n')
    const zip = zipFolder(dir, { maxBytes: 1024, skip: name => name === 'sent.pdf' })
    expect([zip.files, zip.skipped]).toEqual([1, ['sent.pdf']])
  })
})

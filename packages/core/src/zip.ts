import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'

/**
 * A folder as one `.zip` file, in memory: how a Ticket's work leaves a server for the owner's
 * device (the app's download, a chat attachment). Deflate, UTF-8 names, no ZIP64, so the archive is
 * capped well below 4 GB. Symbolic links and junctions inside the folder are skipped, never followed.
 */

export interface ZipResult {
  readonly bytes: Buffer
  readonly files: number
  /** Folders left out by name (`.git`, `node_modules`) and links, relative to the root. */
  readonly skipped: string[]
}

export class ZipTooLarge extends Error {}

const SKIP_DIRS = new Set(['.git', 'node_modules'])

/** `skip`: a file (by its `/`-separated name in the zip) to leave out, listed in `skipped`. */
export function zipFolder(root: string, options: { maxBytes: number, skip?: (name: string, path: string) => boolean }): ZipResult {
  const entries: Array<{ name: string, path: string, mtime: Date }> = []
  const skipped: string[] = []
  let total = 0
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name)
      const name = relative(root, path).split(sep).join('/')
      if (entry.isSymbolicLink()) {
        skipped.push(name)
      } else if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) skipped.push(`${name}/`)
        else walk(path)
      } else if (entry.isFile()) {
        if (options.skip?.(name, path) === true) {
          skipped.push(name)
          continue
        }
        const stat = lstatSync(path)
        total += stat.size
        if (total > options.maxBytes) throw new ZipTooLarge(`more than ${Math.round(options.maxBytes / 1_048_576)} MB of files`)
        entries.push({ name, path, mtime: stat.mtime })
      }
    }
  }
  walk(root)

  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const data = readFileSync(e.path)
    const packed = deflateRawSync(data)
    const stored = packed.length >= data.length
    const body = stored ? data : packed
    const name = Buffer.from(e.name, 'utf8')
    const { time, date } = dosTime(e.mtime)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(stored ? 0 : 8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(stored ? 0 : 8, 10)
    header.writeUInt16LE(time, 12)
    header.writeUInt16LE(date, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(body.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    parts.push(local, name, body)
    central.push(header, name)
    offset += local.length + name.length + body.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return { bytes: Buffer.concat([...parts, directory, end]), files: entries.length, skipped }
}

function dosTime(d: Date): { time: number, date: number } {
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

import { readFileSync } from 'node:fs'
import { extname, posix } from 'node:path'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { type XmlElement, childrenNamed, el, mutable, parseXml, serialize } from './xml.ts'

/** An Office Open XML package (.docx, .xlsx, .pptx and their templates): a zip of parts. */

export type OfficeKind = 'docx' | 'xlsx' | 'pptx'

const KINDS: Record<string, OfficeKind> = {
  '.docx': 'docx', '.docm': 'docx', '.dotx': 'docx',
  '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.xltx': 'xlsx',
  '.pptx': 'pptx', '.pptm': 'pptx', '.potx': 'pptx',
}

export function kindOf(path: string): OfficeKind | null {
  return KINDS[extname(path).toLowerCase()] ?? null
}

const MAX_UNPACKED_BYTES = 512 * 1_048_576

class TooLarge extends Error {
  constructor(maxBytes: number) {
    super(`the file unpacks to more than ${Math.round(maxBytes / 1_048_576)} MB, more than an office file holds; it is not opened`)
  }
}

export interface Relationship {
  readonly id: string
  readonly type: string
  /** The part it points to, as a package path without the leading slash; the raw target when external. */
  readonly target: string
  readonly external: boolean
}

export class OfficePackage {
  readonly kind: OfficeKind
  private readonly files: Record<string, Uint8Array>
  private readonly parsed = new Map<string, XmlElement>()

  constructor(kind: OfficeKind, files: Record<string, Uint8Array>) {
    this.kind = kind
    this.files = files
  }

  static open(path: string): OfficePackage {
    const kind = kindOf(path)
    if (kind === null) throw new Error(`${path} is not a Word, Excel or PowerPoint file (.docx, .xlsx, .pptx)`)
    return OfficePackage.fromBytes(kind, readFileSync(path))
  }

  /** `maxBytes` caps the unpacked size: a small file sent by anyone can otherwise unpack to gigabytes in memory. */
  static fromBytes(kind: OfficeKind, bytes: Uint8Array, maxBytes = MAX_UNPACKED_BYTES): OfficePackage {
    let files: Record<string, Uint8Array>
    let total = 0
    try {
      files = unzipSync(bytes, {
        filter: (file) => {
          total += file.originalSize
          if (total > maxBytes) throw new TooLarge(maxBytes)
          return true
        },
      })
    } catch (error) {
      if (error instanceof TooLarge) throw error
      throw new Error(`not a readable zip package: ${(error as Error).message}. Legacy .doc/.xls/.ppt files are not supported`)
    }
    return new OfficePackage(kind, files)
  }

  parts(): string[] {
    return Object.keys(this.files).filter(p => !p.endsWith('/'))
  }

  has(part: string): boolean {
    return part in this.files
  }

  text(part: string): string {
    const bytes = this.files[part]
    if (bytes === undefined) throw new Error(`the package has no part ${part}`)
    return strFromU8(bytes)
  }

  /** The part parsed; throws with the part's name when it is missing or malformed. */
  xml(part: string): XmlElement {
    const cached = this.parsed.get(part)
    if (cached !== undefined) return cached
    let root: XmlElement
    try {
      root = parseXml(this.text(part))
    } catch (error) {
      throw new Error(`${part}: ${(error as Error).message}`)
    }
    this.parsed.set(part, root)
    return root
  }

  /** The relationships of a part (`""` for the package's own), targets resolved to package paths. */
  rels(part: string): Relationship[] {
    const dir = posix.dirname(part)
    const relsPart = part === '' ? '_rels/.rels' : `${dir === '.' ? '' : `${dir}/`}_rels/${posix.basename(part)}.rels`
    if (!this.has(relsPart)) return []
    return childrenNamed(this.xml(relsPart), 'Relationship').map((r) => {
      const external = r.attrs.TargetMode === 'External'
      const raw = r.attrs.Target ?? ''
      const target = external ? raw : raw.startsWith('/') ? raw.slice(1) : posix.normalize(posix.join(part === '' ? '' : dir, raw))
      return { id: r.attrs.Id ?? '', type: r.attrs.Type ?? '', target, external }
    })
  }

  /** The first relationship of a part whose type ends with `/<suffix>` (e.g. `officeDocument`). */
  rel(part: string, suffix: string): Relationship | undefined {
    return this.rels(part).find(r => r.type.endsWith(`/${suffix}`))
  }

  /** Replaces a part's XML with an edited tree (the parsed copy is the one edited in place). */
  setXml(part: string, root: XmlElement): void {
    this.files[part] = strToU8(serialize(root))
    this.parsed.set(part, root)
  }

  setBytes(part: string, bytes: Uint8Array): void {
    this.files[part] = bytes
    this.parsed.delete(part)
  }

  remove(part: string): void {
    delete this.files[part]
    this.parsed.delete(part)
  }

  /** The package as a zip, `[Content_Types].xml` first as Office expects. */
  bytes(): Uint8Array {
    const ordered: Record<string, Uint8Array> = {}
    if (this.files['[Content_Types].xml'] !== undefined) ordered['[Content_Types].xml'] = this.files['[Content_Types].xml']
    for (const [name, data] of Object.entries(this.files)) if (name !== '[Content_Types].xml') ordered[name] = data
    return zipSync(ordered)
  }

  /** Adds a relationship from `part` and returns its id. */
  addRel(part: string, type: string, target: string): string {
    const dir = posix.dirname(part)
    const relsPart = `${dir === '.' ? '' : `${dir}/`}_rels/${posix.basename(part)}.rels`
    const root = this.has(relsPart) ? mutable(this.xml(relsPart)) : el('Relationships', { xmlns: 'http://schemas.openxmlformats.org/package/2006/relationships' })
    const used = new Set(childrenNamed(root, 'Relationship').map(r => r.attrs.Id))
    let n = used.size + 1
    while (used.has(`rId${n}`)) n++
    const relative = posix.relative(dir === '.' ? '' : dir, target)
    root.children.push(el('Relationship', { Id: `rId${n}`, Type: type, Target: relative }))
    this.setXml(relsPart, root)
    return `rId${n}`
  }

  /** Declares a part's content type with an Override, replacing any earlier one. */
  setContentType(part: string, contentType: string | null): void {
    const root = mutable(this.xml('[Content_Types].xml'))
    root.children = root.children.filter(c => typeof c === 'string' || !(c.name === 'Override' && c.attrs.PartName === `/${part}`))
    if (contentType !== null) root.children.push(el('Override', { PartName: `/${part}`, ContentType: contentType }))
    this.setXml('[Content_Types].xml', root)
  }

  /** The main document part: word/document.xml, xl/workbook.xml or ppt/presentation.xml. */
  main(): string {
    const target = this.rel('', 'officeDocument')?.target
    if (target === undefined) throw new Error('_rels/.rels names no main document part')
    return target
  }
}

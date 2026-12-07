import type { OfficePackage } from './package.ts'
import { type Box, EMU_PER_INCH, EMU_PER_PT, type Shape, deck } from './pptx.ts'
import { cells, sheets } from './xlsx.ts'
import { childrenNamed } from './xml.ts'
import { readDocx } from './docx.ts'

/**
 * What would make a file fail to open, or look wrong when it does: the package structure, every XML
 * part, then per kind formula errors (Excel) and shapes off the slide, overlapping or overflowing
 * (PowerPoint). Overflow is an estimate from font size and box size; a render settles it.
 */

export interface Finding {
  readonly level: 'error' | 'warning' | 'note'
  readonly where: string
  readonly text: string
}

/** Template text left in: matched case-insensitively for phrases, exactly for the all-caps markers. */
const LEFTOVER = /[Ll]orem ipsum|[Cc]lick to add|\{\{[^}]*\}\}|\bTODO\b|\bTBD\b|\bXXX+\b/

function structure(pkg: OfficePackage): Finding[] {
  const out: Finding[] = []
  if (!pkg.has('[Content_Types].xml')) return [{ level: 'error', where: '[Content_Types].xml', text: 'missing: Office will not open the file' }]
  const types = pkg.xml('[Content_Types].xml')
  const defaults = new Set(childrenNamed(types, 'Default').map(d => (d.attrs.Extension ?? '').toLowerCase()))
  const overrides = new Set(childrenNamed(types, 'Override').map(o => (o.attrs.PartName ?? '').replace(/^\//, '')))
  for (const part of overrides) {
    if (!pkg.has(part)) out.push({ level: 'error', where: '[Content_Types].xml', text: `names ${part}, which the package does not have` })
  }
  for (const part of pkg.parts()) {
    if (part === '[Content_Types].xml') continue
    // `_rels/.rels` has the extension `rels`, which extname (dotfile rule) does not report.
    const extension = /\.([^./]+)$/.exec(part)?.[1]?.toLowerCase() ?? ''
    if (!overrides.has(part) && !defaults.has(extension)) {
      out.push({ level: 'error', where: part, text: 'has no content type in [Content_Types].xml' })
    }
    if (/\.(xml|rels|vml)$/i.test(part)) {
      try {
        pkg.xml(part)
      } catch (error) {
        out.push({ level: 'error', where: part, text: `malformed XML: ${(error as Error).message.replace(`${part}: `, '')}` })
      }
    }
    if (part.endsWith('.rels')) continue
    for (const rel of safeRels(pkg, part)) {
      if (!rel.external && !pkg.has(rel.target)) out.push({ level: 'error', where: part, text: `relationship ${rel.id} points to ${rel.target}, which the package does not have` })
    }
  }
  for (const rel of safeRels(pkg, '')) {
    if (!rel.external && !pkg.has(rel.target)) out.push({ level: 'error', where: '_rels/.rels', text: `points to ${rel.target}, which the package does not have` })
  }
  return out
}

function safeRels(pkg: OfficePackage, part: string) {
  try {
    return pkg.rels(part)
  } catch {
    return []
  }
}

function excel(pkg: OfficePackage): Finding[] {
  const out: Finding[] = []
  let uncomputed = 0
  for (const sheet of sheets(pkg)) {
    for (const cell of cells(pkg, sheet)) {
      const where = `${sheet.name}!${cell.ref}`
      if (cell.error) out.push({ level: 'error', where, text: `shows ${cell.value}${cell.formula === null ? '' : ` from =${cell.formula}`}` })
      else if (cell.formula !== null && cell.value === null) uncomputed++
      if (cell.formula !== null && /#REF!/.test(cell.formula)) out.push({ level: 'error', where, text: `formula has a broken reference: =${cell.formula}` })
      if (cell.value !== null && cell.formula === null && LEFTOVER.test(cell.value)) out.push({ level: 'warning', where, text: `looks like placeholder text: ${JSON.stringify(cell.value)}` })
    }
  }
  if (uncomputed > 0) {
    out.push({ level: 'note', where: 'workbook', text: `${uncomputed} formula${uncomputed === 1 ? ' has' : 's have'} no computed value saved; Excel computes them on open, but previews and readers show them empty. office_render (with LibreOffice) computes and shows them` })
  }
  return out
}

function area(b: Box): number {
  return Math.max(0, b.w) * Math.max(0, b.h)
}

function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

/** Lines the text needs at its font size in a box this wide (average glyph ≈ 0.5 em), times 1.2 leading. */
export function neededHeight(shape: Shape, box: Box): number {
  const pt = shape.fontPt ?? 18
  const charsPerLine = Math.max(1, Math.floor((box.w - 0.2 * EMU_PER_INCH) / (pt * 0.5 * EMU_PER_PT)))
  const lines = shape.paragraphs.reduce((n, p) => n + p.split('\n').reduce((m, l) => m + Math.max(1, Math.ceil(l.length / charsPerLine)), 0), 0)
  return lines * pt * 1.2 * EMU_PER_PT + 0.1 * EMU_PER_INCH
}

function powerpoint(pkg: OfficePackage): Finding[] {
  const out: Finding[] = []
  const d = deck(pkg)
  for (const slide of d.slides) {
    const where = (s: Shape) => `slide ${slide.index}, ${s.name}`
    const placed = slide.shapes.filter(s => s.box !== null && !s.inGroup) as Array<Shape & { box: Box }>
    for (const s of placed) {
      const { x, y, w, h } = s.box
      if (x < 0 || y < 0 || x + w > d.width + EMU_PER_PT || y + h > d.height + EMU_PER_PT) {
        out.push({ level: 'error', where: where(s), text: `extends past the slide edge (slide is ${(d.width / EMU_PER_INCH).toFixed(2)}" × ${(d.height / EMU_PER_INCH).toFixed(2)}")` })
      }
      const words = s.paragraphs.join(' ').trim()
      if (s.kind === 'text' && words !== '' && !s.autofit) {
        const need = neededHeight(s, s.box)
        if (need > s.box.h * 1.15) out.push({ level: 'warning', where: where(s), text: `text likely overflows its box (needs about ${(need / EMU_PER_INCH).toFixed(2)}" of ${(s.box.h / EMU_PER_INCH).toFixed(2)}" at ${s.fontPt ?? 18} pt); shorten it, enlarge the box or lower the font` })
      }
      if (LEFTOVER.test(words)) out.push({ level: 'warning', where: where(s), text: `looks like placeholder text: ${JSON.stringify(words.slice(0, 80))}` })
      if (s.kind === 'picture' && s.alt === '') out.push({ level: 'note', where: where(s), text: 'picture has no alt text' })
    }
    const texts = placed.filter(s => (s.kind === 'text' && s.paragraphs.some(p => p !== '')) || s.kind === 'table' || s.kind === 'chart')
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        const a = texts[i]!
        const b = texts[j]!
        const shared = overlap(a.box, b.box)
        if (shared > 0.05 * Math.min(area(a.box), area(b.box))) out.push({ level: 'warning', where: `slide ${slide.index}`, text: `${a.name} and ${b.name} overlap` })
      }
    }
    if (slide.shapes.every(s => s.paragraphs.every(p => p === '') && s.kind === 'text')) out.push({ level: 'warning', where: `slide ${slide.index}`, text: 'is empty' })
  }
  return out
}

function word(pkg: OfficePackage): Finding[] {
  const text = readDocx(pkg)
  const out: Finding[] = []
  const leftover = LEFTOVER.exec(text)
  if (leftover !== null) out.push({ level: 'warning', where: 'document', text: `contains placeholder text near ${JSON.stringify(text.slice(Math.max(0, leftover.index - 30), leftover.index + 40))}` })
  if (/\{[+-]/.test(text)) out.push({ level: 'note', where: 'document', text: 'has tracked changes ({+inserted+} / {-deleted-} in office_read)' })
  if (text.trim() === '') out.push({ level: 'warning', where: 'document', text: 'has no text' })
  return out
}

export function check(pkg: OfficePackage): Finding[] {
  const found = structure(pkg)
  if (found.some(f => f.text.startsWith('malformed XML'))) {
    return [...found, { level: 'note', where: pkg.kind, text: 'content checks wait until the XML is fixed' }]
  }
  try {
    found.push(...pkg.kind === 'xlsx' ? excel(pkg) : pkg.kind === 'pptx' ? powerpoint(pkg) : word(pkg))
  } catch (error) {
    found.push({ level: 'error', where: pkg.kind, text: `could not be read: ${(error as Error).message}` })
  }
  return found
}

export function formatFindings(findings: readonly Finding[]): string {
  if (findings.length === 0) return 'No problems found.'
  const order = { error: 0, warning: 1, note: 2 } as const
  const counts = (['error', 'warning', 'note'] as const).map(l => [l, findings.filter(f => f.level === l).length] as const).filter(([, n]) => n > 0)
  return [
    counts.map(([l, n]) => `${n} ${l}${n === 1 ? '' : 's'}`).join(', '),
    ...[...findings].sort((a, b) => order[a.level] - order[b.level]).map(f => `- ${f.level.toUpperCase()} ${f.where}: ${f.text}`),
  ].join('\n')
}

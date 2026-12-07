import type { OfficePackage } from './package.ts'
import { type XmlElement, child, childrenNamed, elements, find, findAll, textOf } from './xml.ts'

/** A deck's slides as shapes with their boxes (EMU), text, font size and fit, read for text and checks. */

export interface Box { readonly x: number, readonly y: number, readonly w: number, readonly h: number }

export interface Shape {
  readonly name: string
  readonly kind: 'text' | 'picture' | 'table' | 'chart' | 'other'
  /** null when the shape and its layout give no position. */
  readonly box: Box | null
  readonly paragraphs: readonly string[]
  /** The largest font size its text asks for, in points; null when it inherits one. */
  readonly fontPt: number | null
  /** Whether PowerPoint shrinks the text or grows the box to fit. */
  readonly autofit: boolean
  readonly inGroup: boolean
  readonly placeholder: string | null
  readonly alt: string
  readonly rows: ReadonlyArray<readonly string[]>
}

export interface Slide {
  readonly index: number
  readonly part: string
  readonly hidden: boolean
  readonly shapes: readonly Shape[]
  readonly notes: string
}

export interface Deck {
  readonly width: number
  readonly height: number
  readonly slides: readonly Slide[]
}

export const EMU_PER_INCH = 914_400
export const EMU_PER_PT = 12_700

function xfrmBox(xfrm: XmlElement | undefined): Box | null {
  const off = xfrm === undefined ? undefined : child(xfrm, 'a:off')
  const ext = xfrm === undefined ? undefined : child(xfrm, 'a:ext')
  if (off === undefined || ext === undefined) return null
  return { x: Number(off.attrs.x ?? 0), y: Number(off.attrs.y ?? 0), w: Number(ext.attrs.cx ?? 0), h: Number(ext.attrs.cy ?? 0) }
}

function placeholderOf(node: XmlElement): { type: string, idx: string } | null {
  const ph = find(child(node, 'p:nvSpPr') ?? child(node, 'p:nvPicPr') ?? child(node, 'p:nvGraphicFramePr') ?? node, 'p:ph')
  return ph === undefined ? null : { type: ph.attrs.type ?? 'body', idx: ph.attrs.idx ?? '' }
}

/** The box a placeholder inherits from its layout, then the master. */
function inheritedBox(pkg: OfficePackage, part: string, ph: { type: string, idx: string }): Box | null {
  const layout = pkg.rel(part, 'slideLayout')?.target
  for (const source of [layout, layout === undefined ? undefined : pkg.rel(layout, 'slideMaster')?.target]) {
    if (source === undefined || !pkg.has(source)) continue
    const candidates = findAll(pkg.xml(source), 'p:sp').map(sp => ({ sp, ph: placeholderOf(sp) })).filter(c => c.ph !== null)
    const match = candidates.find(c => ph.idx !== '' && c.ph!.idx === ph.idx) ?? candidates.find(c => c.ph!.type === ph.type)
    const box = match === undefined ? null : xfrmBox(find(child(match.sp, 'p:spPr') ?? match.sp, 'a:xfrm'))
    if (box !== null) return box
  }
  return null
}

function paragraphsOf(body: XmlElement | undefined): string[] {
  if (body === undefined) return []
  return childrenNamed(body, 'a:p').map((p) => {
    const indent = '  '.repeat(Number(child(p, 'a:pPr')?.attrs.lvl ?? 0))
    const text = elements(p).map(c => c.name === 'a:r' || c.name === 'a:fld' ? findAll(c, 'a:t').map(textOf).join('') : c.name === 'a:br' ? '\n' : '').join('')
    return text === '' ? '' : indent + text
  })
}

function fontPtOf(body: XmlElement | undefined): number | null {
  if (body === undefined) return null
  const sizes = [...findAll(body, 'a:rPr'), ...findAll(body, 'a:endParaRPr'), ...findAll(body, 'a:defRPr')]
    .map(r => Number(r.attrs.sz)).filter(n => Number.isFinite(n) && n > 0)
  return sizes.length === 0 ? null : Math.max(...sizes) / 100
}

function shapesOf(pkg: OfficePackage, part: string, tree: XmlElement, inGroup: boolean): Shape[] {
  const out: Shape[] = []
  for (const node of elements(tree)) {
    const cNvPr = find(node, 'p:cNvPr')
    const name = cNvPr?.attrs.name ?? node.name
    const alt = cNvPr?.attrs.descr ?? ''
    const ph = placeholderOf(node)
    const base = { name, inGroup, placeholder: ph === null ? null : ph.type, alt, paragraphs: [] as string[], fontPt: null, autofit: false, rows: [] as string[][] }
    if (node.name === 'p:grpSp') {
      out.push(...shapesOf(pkg, part, node, true))
    } else if (node.name === 'p:sp') {
      const body = child(node, 'p:txBody')
      const bodyPr = body === undefined ? undefined : child(body, 'a:bodyPr')
      const own = xfrmBox(find(child(node, 'p:spPr') ?? node, 'a:xfrm'))
      out.push({
        ...base, kind: 'text',
        box: own ?? (ph === null ? null : inheritedBox(pkg, part, ph)),
        paragraphs: paragraphsOf(body),
        fontPt: fontPtOf(body),
        autofit: bodyPr !== undefined && (child(bodyPr, 'a:normAutofit') !== undefined || child(bodyPr, 'a:spAutoFit') !== undefined),
      })
    } else if (node.name === 'p:pic') {
      out.push({ ...base, kind: 'picture', box: xfrmBox(find(child(node, 'p:spPr') ?? node, 'a:xfrm')) })
    } else if (node.name === 'p:graphicFrame') {
      const box = xfrmBox(child(node, 'p:xfrm'))
      const tbl = find(node, 'a:tbl')
      if (tbl !== undefined) {
        const rows = findAll(tbl, 'a:tr').map(tr => findAll(tr, 'a:tc').map(tc => paragraphsOf(child(tc, 'a:txBody')).join(' ').trim()))
        out.push({ ...base, kind: 'table', box, rows })
      } else {
        out.push({ ...base, kind: find(node, 'c:chart') === undefined ? 'other' : 'chart', box })
      }
    } else if (node.name === 'p:cxnSp' || node.name === 'mc:AlternateContent') {
      out.push({ ...base, kind: 'other', box: xfrmBox(find(node, 'a:xfrm')) })
    }
  }
  return out
}

function notesOf(pkg: OfficePackage, part: string): string {
  const notes = pkg.rel(part, 'notesSlide')?.target
  if (notes === undefined || !pkg.has(notes)) return ''
  return findAll(pkg.xml(notes), 'p:sp')
    .filter(sp => placeholderOf(sp)?.type === 'body')
    .flatMap(sp => paragraphsOf(child(sp, 'p:txBody')))
    .join('\n').trim()
}

export function deck(pkg: OfficePackage): Deck {
  const main = pkg.main()
  const presentation = pkg.xml(main)
  const size = find(presentation, 'p:sldSz')
  const rels = pkg.rels(main)
  const list = find(presentation, 'p:sldIdLst')
  const parts = list === undefined ? [] : childrenNamed(list, 'p:sldId').map(s => rels.find(r => r.id === s.attrs['r:id'])?.target ?? '')
  const slides = parts.filter(p => pkg.has(p)).map((part, i) => {
    const root = pkg.xml(part)
    const tree = find(root, 'p:spTree')
    return { index: i + 1, part, hidden: root.attrs.show === '0', shapes: tree === undefined ? [] : shapesOf(pkg, part, tree, false), notes: notesOf(pkg, part) }
  })
  return { width: Number(size?.attrs.cx ?? 12_192_000), height: Number(size?.attrs.cy ?? 6_858_000), slides }
}

function inches(emu: number): string {
  return (emu / EMU_PER_INCH).toFixed(2).replace(/\.?0+$/, '')
}

export function readPptx(pkg: OfficePackage): string {
  const d = deck(pkg)
  const head = `Deck: ${d.slides.length} slide${d.slides.length === 1 ? '' : 's'}, ${inches(d.width)}" × ${inches(d.height)}"`
  const slides = d.slides.map((s) => {
    const lines = [`## Slide ${s.index}${s.hidden ? ' (hidden)' : ''}`]
    for (const shape of s.shapes) {
      const where = shape.box === null ? '' : ` @ ${inches(shape.box.x)},${inches(shape.box.y)} ${inches(shape.box.w)}×${inches(shape.box.h)}in`
      const label = `[${shape.placeholder === null ? shape.kind : `${shape.placeholder} placeholder`}: ${shape.name}${where}]`
      if (shape.kind === 'text') {
        const text = shape.paragraphs.filter(p => p !== '')
        if (text.length > 0) lines.push(label, ...text)
      } else if (shape.kind === 'table') {
        lines.push(label, ...shape.rows.map(r => `| ${r.join(' | ')} |`))
      } else if (shape.kind === 'picture') {
        lines.push(`${label}${shape.alt === '' ? ' (no alt text)' : ` alt: ${shape.alt}`}`)
      } else if (shape.kind === 'chart') {
        lines.push(label)
      }
    }
    if (s.notes !== '') lines.push(`Notes: ${s.notes}`)
    return lines.join('\n')
  })
  return [head, ...slides].join('\n\n')
}

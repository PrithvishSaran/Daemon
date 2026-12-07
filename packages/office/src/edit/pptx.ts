import { posix } from 'node:path'
import type { OfficePackage } from '../package.ts'
import { type MutableElement, type XmlElement, child, childrenNamed, el, find, findAll, mutable } from '../xml.ts'

/**
 * Slide edits inside the deck's own template: set a shape's text keeping its paragraph and run
 * formatting, add a slide from one of the deck's layouts (its placeholders inherit the template's
 * position, fonts and colours), delete or move a slide.
 */

export type PptxOp =
  | { op: 'set_text', slide: number, shape: string, text: string }
  | { op: 'delete_shape', slide: number, shape: string }
  | { op: 'add_slide', layout: string, after?: number }
  | { op: 'delete_slide', slide: number }
  | { op: 'move_slide', slide: number, to: number }

const NS = {
  'xmlns:a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
  'xmlns:r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'xmlns:p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
}
const SLIDE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide'
const LAYOUT_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout'
const SLIDE_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
const PH_NAMES: Record<string, string> = { title: 'Title', ctrTitle: 'Title', subTitle: 'Subtitle', body: 'Content Placeholder', pic: 'Picture Placeholder', chart: 'Chart Placeholder', tbl: 'Table Placeholder' }

function clone(node: XmlElement): MutableElement {
  return { name: node.name, attrs: { ...node.attrs }, children: node.children.map(c => (typeof c === 'string' ? c : clone(c))) }
}

export class PptxEditor {
  private readonly pkg: OfficePackage
  private readonly main: string
  readonly done: string[] = []

  constructor(pkg: OfficePackage) {
    this.pkg = pkg
    this.main = pkg.main()
  }

  private list(): MutableElement {
    const list = find(this.pkg.xml(this.main), 'p:sldIdLst')
    if (list === undefined) {
      const root = mutable(this.pkg.xml(this.main))
      const made = el('p:sldIdLst')
      const at = root.children.findIndex(c => typeof c !== 'string' && c.name === 'p:sldMasterIdLst')
      root.children.splice(at + 1, 0, made)
      return made
    }
    return mutable(list)
  }

  private slidePart(n: number): string {
    const ids = childrenNamed(this.list(), 'p:sldId')
    const id = ids[n - 1]
    if (id === undefined) throw new Error(`there is no slide ${n} (the deck has ${ids.length})`)
    return this.pkg.rels(this.main).find(r => r.id === id.attrs['r:id'])!.target
  }

  private shape(n: number, name: string): { sp: MutableElement, part: string } {
    const part = this.slidePart(n)
    const all = [...findAll(this.pkg.xml(part), 'p:sp'), ...findAll(this.pkg.xml(part), 'p:graphicFrame'), ...findAll(this.pkg.xml(part), 'p:pic')]
    // A name, else a placeholder by type ("title", "body") or type#idx ("body#2").
    const [type, idx] = name.split('#')
    const ph = (s: XmlElement) => {
      const p = find(s, 'p:ph')
      return p === undefined ? undefined : { type: p.attrs.type ?? 'body', idx: p.attrs.idx }
    }
    const sp = all.find(s => find(s, 'p:cNvPr')?.attrs.name === name)
      ?? all.find(s => ph(s)?.type === type && (idx === undefined || ph(s)?.idx === idx))
      ?? (type === 'title' ? all.find(s => ph(s)?.type === 'ctrTitle') : undefined)
    if (sp === undefined) throw new Error(`slide ${n} has no shape "${name}" (office_read lists the names and placeholder types)`)
    return { sp: mutable(sp), part }
  }

  apply(op: PptxOp): void {
    switch (op.op) {
      case 'set_text': {
        const { sp, part } = this.shape(op.slide, op.shape)
        if (sp.name !== 'p:sp') throw new Error(`"${op.shape}" is not a text shape`)
        let body = sp.children.find((c): c is MutableElement => typeof c !== 'string' && c.name === 'p:txBody')
        if (body === undefined) { body = el('p:txBody', {}, [el('a:bodyPr'), el('a:lstStyle')]); sp.children.push(body) }
        const old = childrenNamed(body, 'a:p')
        const pPr = old.map(p => child(p, 'a:pPr')).find(Boolean)
        const rPr = old.flatMap(p => findAll(p, 'a:rPr')).at(0) ?? old.map(p => child(p, 'a:endParaRPr')).find(Boolean)
        body.children = body.children.filter(c => typeof c === 'string' || c.name !== 'a:p')
        for (const line of op.text.split('\n')) {
          const p = el('a:p', {}, pPr === undefined ? [] : [clone(pPr)])
          if (line !== '') p.children.push(el('a:r', {}, [rPr === undefined ? el('a:rPr', { lang: 'en-US' }) : { ...clone(rPr), name: 'a:rPr' }, el('a:t', {}, [line])]))
          else p.children.push(rPr === undefined ? el('a:endParaRPr', { lang: 'en-US' }) : { ...clone(rPr), name: 'a:endParaRPr' })
          body.children.push(p)
        }
        this.pkg.setXml(part, this.pkg.xml(part))
        this.done.push(`slide ${op.slide}: "${op.shape}" text set`)
        return
      }
      case 'delete_shape': {
        const { sp, part } = this.shape(op.slide, op.shape)
        const root = mutable(this.pkg.xml(part))
        const remove = (node: MutableElement): boolean => {
          const i = node.children.indexOf(sp)
          if (i !== -1) { node.children.splice(i, 1); return true }
          return node.children.some(c => typeof c !== 'string' && remove(c))
        }
        remove(root)
        this.pkg.setXml(part, root)
        this.done.push(`slide ${op.slide}: "${op.shape}" deleted`)
        return
      }
      case 'add_slide': {
        const layout = this.layout(op.layout)
        const n = 1 + Math.max(0, ...this.pkg.parts().map(p => /^ppt\/slides\/slide(\d+)\.xml$/.exec(p)?.[1]).filter(Boolean).map(Number))
        const part = `ppt/slides/slide${n}.xml`
        const shapes: MutableElement[] = []
        let id = 2
        for (const sp of findAll(this.pkg.xml(layout.part), 'p:sp')) {
          const ph = find(sp, 'p:ph')
          if (ph === undefined || ['dt', 'ftr', 'sldNum'].includes(ph.attrs.type ?? '')) continue
          // Named the way PowerPoint names them, unique on the slide (layouts may repeat a name).
          const kind = ph.attrs.type ?? 'body'
          const name = `${PH_NAMES[kind] ?? `${kind} Placeholder`} ${id}`
          shapes.push(el('p:sp', {}, [
            el('p:nvSpPr', {}, [el('p:cNvPr', { id: String(id++), name }), el('p:cNvSpPr', {}, [el('a:spLocks', { noGrp: '1' })]), el('p:nvPr', {}, [clone(ph)])]),
            el('p:spPr'),
            el('p:txBody', {}, [el('a:bodyPr'), el('a:lstStyle'), el('a:p', {}, [el('a:endParaRPr', { lang: 'en-US' })])]),
          ]))
        }
        const slide = el('p:sld', NS, [
          el('p:cSld', {}, [el('p:spTree', {}, [
            el('p:nvGrpSpPr', {}, [el('p:cNvPr', { id: '1', name: '' }), el('p:cNvGrpSpPr'), el('p:nvPr')]),
            el('p:grpSpPr'),
            ...shapes,
          ])]),
          el('p:clrMapOvr', {}, [el('a:masterClrMapping')]),
        ])
        this.pkg.setXml(part, slide)
        this.pkg.addRel(part, LAYOUT_REL, layout.part)
        this.pkg.setContentType(part, SLIDE_TYPE)
        const rid = this.pkg.addRel(this.main, SLIDE_REL, part)
        const list = this.list()
        const ids = childrenNamed(list, 'p:sldId')
        const nextId = String(Math.max(255, ...ids.map(s => Number(s.attrs.id))) + 1)
        const at = op.after === undefined ? ids.length : Math.max(0, Math.min(ids.length, op.after))
        const entry = el('p:sldId', { id: nextId, 'r:id': rid })
        const before = ids[at]
        list.children.splice(before === undefined ? list.children.length : list.children.indexOf(before as MutableElement), 0, entry)
        this.pkg.setXml(this.main, this.pkg.xml(this.main))
        this.done.push(`added slide ${at + 1} from layout "${layout.name}" (placeholders: ${shapes.map(s => find(s, 'p:cNvPr')!.attrs.name).join(', ') || 'none'})`)
        return
      }
      case 'delete_slide': {
        const part = this.slidePart(op.slide)
        const list = this.list()
        const entry = childrenNamed(list, 'p:sldId')[op.slide - 1]!
        list.children.splice(list.children.indexOf(entry as MutableElement), 1)
        const relsPart = `${posix.dirname(this.main)}/_rels/${posix.basename(this.main)}.rels`
        const rels = mutable(this.pkg.xml(relsPart))
        rels.children = rels.children.filter(c => typeof c === 'string' || c.attrs.Id !== entry.attrs['r:id'])
        this.pkg.setXml(relsPart, rels)
        this.pkg.setXml(this.main, this.pkg.xml(this.main))
        for (const rel of this.pkg.rels(part)) {
          if (rel.type.endsWith('/notesSlide')) this.removePart(rel.target)
        }
        this.removePart(part)
        this.done.push(`deleted slide ${op.slide}`)
        return
      }
      case 'move_slide': {
        const list = this.list()
        const ids = childrenNamed(list, 'p:sldId') as MutableElement[]
        const entry = ids[op.slide - 1]
        if (entry === undefined || op.to < 1 || op.to > ids.length) throw new Error(`cannot move slide ${op.slide} to ${op.to} (the deck has ${ids.length})`)
        list.children.splice(list.children.indexOf(entry), 1)
        const rest = childrenNamed(list, 'p:sldId') as MutableElement[]
        const before = rest[op.to - 1]
        list.children.splice(before === undefined ? list.children.length : list.children.indexOf(before), 0, entry)
        this.pkg.setXml(this.main, this.pkg.xml(this.main))
        this.done.push(`moved slide ${op.slide} to ${op.to}`)
      }
    }
  }

  private removePart(part: string): void {
    const relsPart = `${posix.dirname(part)}/_rels/${posix.basename(part)}.rels`
    this.pkg.remove(part)
    if (this.pkg.has(relsPart)) this.pkg.remove(relsPart)
    this.pkg.setContentType(part, null)
  }

  private layout(name: string): { part: string, name: string } {
    const all: Array<{ part: string, name: string }> = []
    for (const master of this.pkg.rels(this.main).filter(r => r.type.endsWith('/slideMaster'))) {
      for (const rel of this.pkg.rels(master.target).filter(r => r.type.endsWith('/slideLayout'))) {
        if (this.pkg.has(rel.target)) all.push({ part: rel.target, name: find(this.pkg.xml(rel.target), 'p:cSld')?.attrs.name ?? '' })
      }
    }
    const found = all.find(l => l.name === name) ?? all.find(l => l.name.toLowerCase() === name.toLowerCase())
    if (found === undefined) throw new Error(`no layout "${name}" (layouts: ${all.map(l => `"${l.name}"`).join(', ')})`)
    return found
  }
}



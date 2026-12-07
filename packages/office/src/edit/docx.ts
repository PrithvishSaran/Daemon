import { randomBytes } from 'node:crypto'
import { bodyParagraphs } from '../docx.ts'
import type { OfficePackage } from '../package.ts'
import { type MutableElement, type XmlElement, child, el, elements, find, findAll, mutable } from '../xml.ts'

/**
 * Word edits that keep the document's own formatting: a paragraph's text is changed only where it
 * differs (the runs around the change keep their formatting), and with `tracked` every change is a
 * revision (w:ins / w:del) the person accepts or rejects in Word. Comments are added, answered as
 * threaded replies, and resolved.
 */

export type DocxOp =
  | { op: 'replace', para: number, text: string }
  | { op: 'insert_after', para: number, text: string, style?: string }
  | { op: 'delete', para: number }
  | { op: 'style', para: number, style: string }
  | { op: 'find_replace', find: string, replace: string }
  | { op: 'comment_add', para: number, text: string }
  | { op: 'comment_reply', comment: number, text: string }
  | { op: 'comment_resolve', comment: number }

export interface Revision { readonly tracked: boolean, readonly author: string, readonly date: string }

const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml'
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml'
const COMMENTS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const COMMENTS_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'
const EXTENDED_REL = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended'
const EXTENDED_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml'

function clone(node: XmlElement): MutableElement {
  return { name: node.name, attrs: { ...node.attrs }, children: node.children.map(c => (typeof c === 'string' ? c : clone(c))) }
}

/** A run of `text` with the given run properties; tabs and line breaks become their elements. */
function makeRun(text: string, rPr: XmlElement | undefined, deleted = false): MutableElement {
  const run = el('w:r', {}, rPr === undefined ? [] : [clone(rPr)])
  const parts = text.split(/(\t|\n)/)
  for (const part of parts) {
    if (part === '\t') run.children.push(el('w:tab'))
    else if (part === '\n') run.children.push(el('w:br'))
    else if (part !== '') run.children.push(el(deleted ? 'w:delText' : 'w:t', { 'xml:space': 'preserve' }, [part]))
  }
  return run
}

function runText(run: XmlElement): string {
  return elements(run).map(c => (c.name === 'w:t' || c.name === 'w:delText' ? c.children.join('') : c.name === 'w:tab' ? '\t' : c.name === 'w:br' || c.name === 'w:cr' ? '\n' : '')).join('')
}

/** A run whose content is only text (and properties) can be split at any character. */
function splittable(run: XmlElement): boolean {
  return elements(run).every(c => c.name === 'w:rPr' || c.name === 'w:t')
}

interface Slot { run: MutableElement, parent: MutableElement, start: number, end: number }

/** The runs that make up a paragraph's current text (not deleted text), with their character spans. */
function slots(p: MutableElement): Slot[] {
  const out: Slot[] = []
  let at = 0
  const walk = (node: MutableElement) => {
    for (const c of node.children) {
      if (typeof c === 'string') continue
      if (c.name === 'w:r') {
        const len = runText(c).length
        out.push({ run: c, parent: node, start: at, end: at + len })
        at += len
      } else if (c.name === 'w:ins' || c.name === 'w:hyperlink' || c.name === 'w:smartTag') {
        walk(c)
      }
    }
  }
  walk(p)
  return out
}

/** Makes `offset` fall on a run boundary when the run there can be split; returns the boundary used. */
function cut(p: MutableElement, offset: number, roundUp: boolean): number {
  const s = slots(p).find(x => x.start < offset && offset < x.end)
  if (s === undefined) return offset
  if (!splittable(s.run)) return roundUp ? s.end : s.start
  const text = runText(s.run)
  const rPr = child(s.run, 'w:rPr')
  const left = makeRun(text.slice(0, offset - s.start), rPr)
  const right = makeRun(text.slice(offset - s.start), rPr)
  const i = s.parent.children.indexOf(s.run)
  s.parent.children.splice(i, 1, left, right)
  return offset
}

/** Shrinks a change to whole words, so a revision reads "{-quick-}{+slow+}" and not "{-qu-}{+sl+}". */
function wordBounds(oldText: string, newText: string): { from: number, oldEnd: number, newEnd: number } {
  let from = 0
  while (from < oldText.length && from < newText.length && oldText[from] === newText[from]) from++
  let tail = 0
  while (tail < oldText.length - from && tail < newText.length - from && oldText[oldText.length - 1 - tail] === newText[newText.length - 1 - tail]) tail++
  // Words are whatever sits between spaces, so "$1,000,000" changes as one word.
  const isWord = (c: string | undefined) => c !== undefined && !/\s/.test(c)
  while (from > 0 && (isWord(oldText[from - 1]) || isWord(newText[from - 1])) && (isWord(oldText[from]) || isWord(newText[from]))) from--
  while (tail > 0 && (isWord(oldText[oldText.length - tail]) || isWord(newText[newText.length - tail])) && (isWord(oldText[oldText.length - tail - 1]) || isWord(newText[newText.length - tail - 1]))) tail--
  return { from, oldEnd: oldText.length - tail, newEnd: newText.length - tail }
}

class Ids {
  private next: number
  constructor(pkg: OfficePackage) {
    const ids = findAll(pkg.xml(pkg.main()), 'w:ins').concat(findAll(pkg.xml(pkg.main()), 'w:del')).map(e => Number(e.attrs['w:id'] ?? 0))
    this.next = Math.max(1000, ...ids) + 1
  }
  take(): string {
    return String(this.next++)
  }
}

export class DocxEditor {
  private readonly pkg: OfficePackage
  private readonly rev: Revision
  private readonly ids: Ids
  private readonly paras: MutableElement[]
  private readonly parents = new Map<MutableElement, MutableElement>()
  readonly done: string[] = []

  constructor(pkg: OfficePackage, rev: Revision) {
    this.pkg = pkg
    this.rev = rev
    this.ids = new Ids(pkg)
    // Numbers are fixed before any edit, so ¶ numbers from office_read stay valid for a whole batch.
    this.paras = bodyParagraphs(pkg).map(mutable)
    const walk = (node: MutableElement) => {
      for (const c of node.children) if (typeof c !== 'string') { this.parents.set(c, node); walk(c) }
    }
    walk(mutable(pkg.xml(pkg.main())))
  }

  private para(n: number): MutableElement {
    const p = this.paras[n - 1]
    if (p === undefined) throw new Error(`there is no ¶${n} (the document has ${this.paras.length} paragraphs; office_read with ids shows them)`)
    return p
  }

  private mark(name: 'w:ins' | 'w:del', children: MutableElement[]): MutableElement {
    return el(name, { 'w:id': this.ids.take(), 'w:author': this.rev.author, 'w:date': this.rev.date }, children)
  }

  /** Changes a paragraph's text to `next`, touching only the words that differ. */
  private splice(p: MutableElement, next: string): boolean {
    const current = slots(p).map(s => runText(s.run)).join('')
    if (current === next) return false
    const { from, oldEnd, newEnd } = wordBounds(current, next)
    const start = cut(p, from, false)
    const end = cut(p, oldEnd, true)
    const inserted = next.slice(start, newEnd + (end - oldEnd))
    const all = slots(p)
    const middle = all.filter(s => s.start >= start && s.end <= end && s.end > s.start)
    const before = all.filter(s => s.end <= start).at(-1)
    const rPr = child(middle[0]?.run ?? before?.run ?? all[0]?.run ?? el('w:r'), 'w:rPr')
    // Where the new text goes, found before anything moves: after the last changed run, else after the
    // run before the change, else at the start of the paragraph.
    let parent: MutableElement
    let after: MutableElement | null
    if (middle.length > 0) { parent = middle.at(-1)!.parent; after = middle.at(-1)!.run } else if (before !== undefined) { parent = before.parent; after = before.run } else { parent = p; after = null }
    for (const s of middle) {
      const i = s.parent.children.indexOf(s.run)
      if (this.rev.tracked) {
        const gone = this.mark('w:del', [makeRun(runText(s.run), child(s.run, 'w:rPr'), true)])
        s.parent.children.splice(i, 1, gone)
        if (s.run === after) after = gone
      } else {
        // The last removed run's place is kept by the run before it, or by the paragraph start.
        if (s.run === after) after = i > 0 && typeof s.parent.children[i - 1] !== 'string' ? s.parent.children[i - 1] as MutableElement : null
        s.parent.children.splice(i, 1)
      }
    }
    if (inserted !== '') {
      const run = makeRun(inserted, rPr)
      const at = after !== null ? parent.children.indexOf(after) + 1 : parent.children.findIndex(c => typeof c !== 'string' && c.name === 'w:pPr') + 1
      parent.children.splice(at, 0, this.rev.tracked ? this.mark('w:ins', [run]) : run)
    }
    return true
  }

  private paragraphMark(p: MutableElement, kind: 'w:ins' | 'w:del'): void {
    let pPr = p.children.find((c): c is MutableElement => typeof c !== 'string' && c.name === 'w:pPr')
    if (pPr === undefined) { pPr = el('w:pPr'); p.children.unshift(pPr) }
    let rPr = pPr.children.find((c): c is MutableElement => typeof c !== 'string' && c.name === 'w:rPr')
    if (rPr === undefined) { rPr = el('w:rPr'); pPr.children.push(rPr) }
    rPr.children.push(el(kind, { 'w:id': this.ids.take(), 'w:author': this.rev.author, 'w:date': this.rev.date }))
  }

  apply(op: DocxOp): void {
    switch (op.op) {
      case 'replace': {
        if (this.splice(this.para(op.para), op.text)) this.done.push(`¶${op.para} rewritten`)
        return
      }
      case 'find_replace': {
        if (op.find === '') throw new Error('find is empty')
        let count = 0
        for (const p of this.paras) {
          let from = 0
          for (;;) {
            const text = slots(p).map(s => runText(s.run)).join('')
            const i = text.indexOf(op.find, from)
            if (i === -1) break
            this.splice(p, text.slice(0, i) + op.replace + text.slice(i + op.find.length))
            from = i + op.replace.length
            count++
          }
        }
        this.done.push(`replaced "${op.find}" ${count} time${count === 1 ? '' : 's'}`)
        return
      }
      case 'insert_after': {
        const p = this.para(op.para)
        const pPr = child(p, 'w:pPr')
        const next = el('w:p', {}, pPr === undefined ? [] : [clone(pPr)])
        // A copied paragraph mark must not carry the original's revision marks.
        const nextPPr = next.children[0] as MutableElement | undefined
        if (nextPPr !== undefined) nextPPr.children = nextPPr.children.filter(c => typeof c === 'string' || c.name !== 'w:rPr')
        if (op.style !== undefined) {
          const props = nextPPr ?? el('w:pPr')
          if (nextPPr === undefined) next.children.unshift(props)
          props.children = props.children.filter(c => typeof c === 'string' || c.name !== 'w:pStyle')
          props.children.unshift(el('w:pStyle', { 'w:val': op.style }))
        }
        const firstRun = find(p, 'w:r')
        const run = makeRun(op.text, firstRun === undefined ? undefined : child(firstRun, 'w:rPr'))
        next.children.push(this.rev.tracked ? this.mark('w:ins', [run]) : run)
        if (this.rev.tracked) this.paragraphMark(next, 'w:ins')
        const parent = this.parents.get(p)!
        parent.children.splice(parent.children.indexOf(p) + 1, 0, next)
        this.parents.set(next, parent)
        this.done.push(`inserted a paragraph after ¶${op.para}`)
        return
      }
      case 'delete': {
        const p = this.para(op.para)
        if (this.rev.tracked) {
          this.splice(p, '')
          this.paragraphMark(p, 'w:del')
        } else {
          const parent = this.parents.get(p)!
          const siblings = parent.children.filter(c => typeof c !== 'string' && c.name === 'w:p')
          // A table cell must keep one paragraph.
          if (parent.name === 'w:tc' && siblings.length === 1) this.splice(p, '')
          else parent.children.splice(parent.children.indexOf(p), 1)
        }
        this.done.push(`deleted ¶${op.para}`)
        return
      }
      case 'style': {
        const p = this.para(op.para)
        let pPr = p.children.find((c): c is MutableElement => typeof c !== 'string' && c.name === 'w:pPr')
        if (pPr === undefined) { pPr = el('w:pPr'); p.children.unshift(pPr) }
        pPr.children = pPr.children.filter(c => typeof c === 'string' || c.name !== 'w:pStyle')
        pPr.children.unshift(el('w:pStyle', { 'w:val': op.style }))
        this.done.push(`¶${op.para} styled ${op.style}`)
        return
      }
      case 'comment_add': {
        const p = this.para(op.para)
        const id = this.newComment(op.text, null)
        const at = p.children.findIndex(c => typeof c !== 'string' && c.name === 'w:pPr') + 1
        p.children.splice(at, 0, el('w:commentRangeStart', { 'w:id': id }))
        p.children.push(el('w:commentRangeEnd', { 'w:id': id }), el('w:r', {}, [el('w:commentReference', { 'w:id': id })]))
        this.done.push(`comment c${id} on ¶${op.para}`)
        return
      }
      case 'comment_reply': {
        const parentId = String(op.comment)
        const doc = mutable(this.pkg.xml(this.pkg.main()))
        const start = findAll(doc, 'w:commentRangeStart').find(e => e.attrs['w:id'] === parentId) as MutableElement | undefined
        const end = findAll(doc, 'w:commentRangeEnd').find(e => e.attrs['w:id'] === parentId) as MutableElement | undefined
        if (start === undefined || end === undefined) throw new Error(`there is no comment c${parentId} anchored in the document`)
        const id = this.newComment(op.text, parentId)
        this.insertBeside(start, el('w:commentRangeStart', { 'w:id': id }))
        const ref = this.insertBeside(end, el('w:commentRangeEnd', { 'w:id': id }))
        this.insertBeside(ref, el('w:r', {}, [el('w:commentReference', { 'w:id': id })]))
        this.done.push(`replied to c${parentId} (c${id})`)
        return
      }
      case 'comment_resolve': {
        const para = this.commentParaId(String(op.comment))
        const ext = this.extended()
        let entry = findAll(ext, 'w15:commentEx').find(e => e.attrs['w15:paraId'] === para) as MutableElement | undefined
        if (entry === undefined) { entry = el('w15:commentEx', { 'w15:paraId': para, 'w15:done': '0' }); ext.children.push(entry) }
        entry.attrs['w15:done'] = '1'
        this.pkg.setXml(this.extendedPart()!, ext)
        this.done.push(`resolved c${op.comment}`)
      }
    }
  }

  private insertBeside(node: MutableElement, added: MutableElement): MutableElement {
    const parent = this.parents.get(node) ?? this.findParent(node)
    parent.children.splice(parent.children.indexOf(node) + 1, 0, added)
    this.parents.set(added, parent)
    return added
  }

  private findParent(node: MutableElement): MutableElement {
    let found: MutableElement | null = null
    const walk = (n: MutableElement) => {
      for (const c of n.children) if (typeof c !== 'string') { if (c === node) found = n; else walk(c) }
    }
    walk(mutable(this.pkg.xml(this.pkg.main())))
    if (found === null) throw new Error('anchor not found')
    return found
  }

  private commentsPart(): string {
    const main = this.pkg.main()
    const existing = this.pkg.rel(main, 'comments')?.target
    if (existing !== undefined && this.pkg.has(existing)) return existing
    const part = 'word/comments.xml'
    this.pkg.setXml(part, el('w:comments', { 'xmlns:w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'xmlns:w14': W14 }))
    this.pkg.addRel(main, COMMENTS_REL, part)
    this.pkg.setContentType(part, COMMENTS_TYPE)
    return part
  }

  private extendedPart(): string | undefined {
    const t = this.pkg.rel(this.pkg.main(), 'commentsExtended')?.target
    return t !== undefined && this.pkg.has(t) ? t : undefined
  }

  private extended(): MutableElement {
    const existing = this.extendedPart()
    if (existing !== undefined) return mutable(this.pkg.xml(existing))
    const part = 'word/commentsExtended.xml'
    const root = el('w15:commentsEx', { 'xmlns:w15': W15, 'xmlns:mc': 'http://schemas.openxmlformats.org/markup-compatibility/2006', 'mc:Ignorable': 'w15' })
    this.pkg.setXml(part, root)
    this.pkg.addRel(this.pkg.main(), EXTENDED_REL, part)
    this.pkg.setContentType(part, EXTENDED_TYPE)
    return root
  }

  /** The w14:paraId of a comment's last paragraph (given one if it has none): how threads refer to it. */
  private commentParaId(id: string): string {
    const part = this.commentsPart()
    const root = mutable(this.pkg.xml(part))
    const comment = findAll(root, 'w:comment').find(c => c.attrs['w:id'] === id)
    if (comment === undefined) throw new Error(`there is no comment c${id}`)
    const last = findAll(comment, 'w:p').at(-1) as MutableElement | undefined
    if (last === undefined) throw new Error(`comment c${id} has no paragraph`)
    if (last.attrs['w14:paraId'] === undefined) {
      last.attrs['w14:paraId'] = paraId()
      root.attrs['xmlns:w14'] ??= W14
      this.pkg.setXml(part, root)
    }
    return last.attrs['w14:paraId']!
  }

  private newComment(text: string, parentId: string | null): string {
    const parentPara = parentId === null ? null : this.commentParaId(parentId)
    const part = this.commentsPart()
    const root = mutable(this.pkg.xml(part))
    root.attrs['xmlns:w14'] ??= W14
    const id = String(Math.max(-1, ...findAll(root, 'w:comment').map(c => Number(c.attrs['w:id'] ?? 0))) + 1)
    const pid = paraId()
    const initials = this.rev.author.split(/\s+/).map(w => w[0] ?? '').join('').slice(0, 4)
    root.children.push(el('w:comment', { 'w:id': id, 'w:author': this.rev.author, 'w:date': this.rev.date, 'w:initials': initials }, [
      el('w:p', { 'w14:paraId': pid }, [makeRun(text, undefined)]),
    ]))
    this.pkg.setXml(part, root)
    if (parentPara !== null) {
      const ext = this.extended()
      if (!findAll(ext, 'w15:commentEx').some(e => e.attrs['w15:paraId'] === parentPara)) ext.children.push(el('w15:commentEx', { 'w15:paraId': parentPara, 'w15:done': '0' }))
      ext.children.push(el('w15:commentEx', { 'w15:paraId': pid, 'w15:paraIdParent': parentPara, 'w15:done': '0' }))
      this.pkg.setXml(this.extendedPart()!, ext)
    }
    return id
  }

  save(): void {
    this.pkg.setXml(this.pkg.main(), this.pkg.xml(this.pkg.main()))
  }
}

/** Eight hex digits below 0x80000000, as Word requires of paragraph ids. */
function paraId(): string {
  return (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).toUpperCase().padStart(8, '0')
}

import { posix } from 'node:path'
import { cellName, colNumber, parseCell, references, shiftFormula } from '../formula.ts'
import type { OfficePackage } from '../package.ts'
import { parseTarget, sheets } from '../xlsx.ts'
import { type MutableElement, child, childrenNamed, el, find, findAll, mutable, textOf } from '../xml.ts'

/**
 * Cell edits written into the sheet XML itself, so charts, pivot tables, styles and everything else
 * in the workbook stay as they were (a library re-save drops some of them). A changed input keeps
 * every formula; the saved values of the cells that depend on it are cleared and Excel recomputes
 * the whole workbook on open (fullCalcOnLoad).
 */

export type XlsxOp =
  | { op: 'set', cell: string, value?: string | number | boolean | null, formula?: string }

export class XlsxEditor {
  private readonly pkg: OfficePackage
  private readonly touched = new Set<string>()
  private readonly changed: string[] = []
  readonly done: string[] = []

  constructor(pkg: OfficePackage) {
    this.pkg = pkg
  }

  private sheetRoot(name: string): { root: MutableElement, part: string } {
    const sheet = sheets(this.pkg).find(s => s.name === name)!
    const root = mutable(this.pkg.xml(sheet.part))
    if (!this.touched.has(sheet.part)) {
      this.expandShared(root)
      this.touched.add(sheet.part)
    }
    return { root, part: sheet.part }
  }

  /** Writes every shared formula out in full, so editing one cell of a group cannot break the others. */
  private expandShared(root: MutableElement): void {
    const masters = new Map<string, { formula: string, col: number, row: number }>()
    for (const c of findAll(root, 'c')) {
      const f = child(c, 'f') as MutableElement | undefined
      if (f === undefined || f.attrs.t !== 'shared') continue
      const at = parseCell(c.attrs.r ?? '')
      if (at === null) continue
      const text = textOf(f)
      const si = f.attrs.si ?? ''
      if (text !== '') masters.set(si, { formula: text, col: at.col, row: at.row })
      const master = masters.get(si)
      if (master === undefined) continue
      f.attrs = {}
      f.children = [text !== '' ? text : shiftFormula(master.formula, at.row - master.row, at.col - master.col)]
    }
  }

  apply(op: XlsxOp): void {
    const { sheet, ref } = parseTarget(this.pkg, op.cell)
    const { root, part } = this.sheetRoot(sheet)
    const data = find(root, 'sheetData') as MutableElement | undefined
    if (data === undefined) throw new Error(`sheet ${sheet} has no cell table`)
    const at = parseCell(ref)!
    let row = childrenNamed(data, 'row').find(r => Number(r.attrs.r) === at.row) as MutableElement | undefined
    if (row === undefined) {
      row = el('row', { r: String(at.row) })
      const after = childrenNamed(data, 'row').findIndex(r => Number(r.attrs.r) > at.row)
      data.children.splice(after === -1 ? data.children.length : data.children.indexOf(childrenNamed(data, 'row')[after] as MutableElement), 0, row)
    }
    let cell = childrenNamed(row, 'c').find(c => c.attrs.r === ref) as MutableElement | undefined
    if (cell === undefined) {
      cell = el('c', { r: ref })
      const next = childrenNamed(row, 'c').find(c => colNumber(/^[A-Z]+/.exec(c.attrs.r ?? '')?.[0] ?? '') > at.col)
      row.children.splice(next === undefined ? row.children.length : row.children.indexOf(next as MutableElement), 0, cell)
    }
    const style = cell.attrs.s
    cell.attrs = { r: ref, ...style === undefined ? {} : { s: style } }
    cell.children = []
    let shown: string
    if (op.formula !== undefined && op.formula !== '') {
      cell.children.push(el('f', {}, [op.formula.replace(/^=/, '')]))
      shown = `=${op.formula.replace(/^=/, '')}`
    } else if (op.value === null || op.value === undefined || op.value === '') {
      shown = '(cleared)'
    } else if (typeof op.value === 'number') {
      cell.children.push(el('v', {}, [String(op.value)]))
      shown = String(op.value)
    } else if (typeof op.value === 'boolean') {
      cell.attrs.t = 'b'
      cell.children.push(el('v', {}, [op.value ? '1' : '0']))
      shown = String(op.value).toUpperCase()
    } else {
      cell.attrs.t = 'inlineStr'
      cell.children.push(el('is', {}, [el('t', { 'xml:space': 'preserve' }, [op.value])]))
      shown = JSON.stringify(op.value)
    }
    this.pkg.setXml(part, root)
    this.changed.push(`${sheet}!${ref}`)
    this.done.push(`[${sheet}!${ref}] ${shown}`)
  }

  /** Clears the saved values that edits made stale and asks Excel to recompute on open. */
  save(): void {
    if (this.changed.length === 0) return
    this.clearStale()
    const main = this.pkg.main()
    const workbook = mutable(this.pkg.xml(main))
    let calc = workbook.children.find((c): c is MutableElement => typeof c !== 'string' && c.name === 'calcPr')
    if (calc === undefined) {
      calc = el('calcPr')
      const order = ['sheets', 'functionGroups', 'externalReferences', 'definedNames']
      const last = workbook.children.reduce((at, c, i) => (typeof c !== 'string' && order.includes(c.name) ? i : at), -1)
      workbook.children.splice(last + 1, 0, calc)
    }
    calc.attrs.fullCalcOnLoad = '1'
    this.pkg.setXml(main, workbook)
    // The calculation chain lists formula cells; a stale one makes Excel repair the file.
    const chain = this.pkg.rel(main, 'calcChain')
    if (chain !== undefined) {
      this.pkg.remove(chain.target)
      this.pkg.setContentType(chain.target, null)
      const relsPart = `${posix.dirname(main)}/_rels/${posix.basename(main)}.rels`
      const rels = mutable(this.pkg.xml(relsPart))
      rels.children = rels.children.filter(c => typeof c === 'string' || c.attrs.Id !== chain.id)
      this.pkg.setXml(relsPart, rels)
    }
  }

  private clearStale(): void {
    const parts = sheets(this.pkg)
    const formulas = new Map<string, { cell: MutableElement, part: string, refs: string[] }>()
    for (const s of parts) {
      if (!this.pkg.has(s.part)) continue
      const root = mutable(this.pkg.xml(s.part))
      if (!this.touched.has(s.part)) { this.expandShared(root); this.touched.add(s.part) }
      for (const c of findAll(root, 'c')) {
        const f = child(c, 'f')
        if (f === undefined) continue
        formulas.set(`${s.name}!${c.attrs.r}`, { cell: c as MutableElement, part: s.part, refs: references(textOf(f), s.name).map(a => `${a.sheet}!${cellName(a.col, a.row)}`) })
      }
    }
    const stale = new Set(this.changed)
    for (let grew = true; grew;) {
      grew = false
      for (const [k, f] of formulas) if (!stale.has(k) && f.refs.some(r => stale.has(r))) { stale.add(k); grew = true }
    }
    const dirty = new Set<string>()
    for (const k of stale) {
      const f = formulas.get(k)
      if (f === undefined) continue
      f.cell.children = f.cell.children.filter(c => typeof c === 'string' || c.name !== 'v')
      if (f.cell.attrs.t !== undefined && f.cell.attrs.t !== 'str') delete f.cell.attrs.t
      dirty.add(f.part)
    }
    for (const part of new Set([...dirty, ...this.touched])) this.pkg.setXml(part, this.pkg.xml(part))
    const recomputed = [...stale].filter(k => formulas.has(k) && !this.changed.includes(k)).length
    if (recomputed > 0) this.done.push(`${recomputed} dependent formula${recomputed === 1 ? '' : 's'} will recompute`)
  }
}

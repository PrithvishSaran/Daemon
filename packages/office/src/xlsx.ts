import { type CellAddress, cellName, parseCell, references, shiftFormula } from './formula.ts'
import type { OfficePackage } from './package.ts'
import { child, childrenNamed, find, findAll, textOf } from './xml.ts'

/** A workbook's sheets and cells, with formulas next to the values Excel last computed for them. */

export interface Cell {
  readonly ref: string
  /** The cached value as text; null when the file holds no computed value (a formula never calculated). */
  readonly value: string | null
  readonly formula: string | null
  readonly error: boolean
}

export interface Sheet {
  readonly name: string
  readonly part: string
  readonly hidden: boolean
}

export function sheets(pkg: OfficePackage): Sheet[] {
  const main = pkg.main()
  const rels = pkg.rels(main)
  const list = find(pkg.xml(main), 'sheets')
  if (list === undefined) return []
  return childrenNamed(list, 'sheet').map((s) => {
    const id = s.attrs['r:id'] ?? ''
    const part = rels.find(r => r.id === id)?.target ?? ''
    return { name: s.attrs.name ?? '', part, hidden: s.attrs.state === 'hidden' || s.attrs.state === 'veryHidden' }
  })
}

function sharedStrings(pkg: OfficePackage): string[] {
  const rel = pkg.rel(pkg.main(), 'sharedStrings')
  if (rel === undefined || !pkg.has(rel.target)) return []
  return childrenNamed(pkg.xml(rel.target), 'si').map(si => findAll(si, 't').map(textOf).join(''))
}

/** Every cell that holds a value or a formula, in sheet order. */
export function cells(pkg: OfficePackage, sheet: Sheet, shared = sharedStrings(pkg)): Cell[] {
  if (!pkg.has(sheet.part)) return []
  const data = find(pkg.xml(sheet.part), 'sheetData')
  if (data === undefined) return []
  const out: Cell[] = []
  // Shared formulas are written once, on their first cell; the rest carry only the group id.
  const masters = new Map<string, { formula: string, col: number, row: number }>()
  for (const row of childrenNamed(data, 'row')) {
    for (const c of childrenNamed(row, 'c')) {
      const f = child(c, 'f')
      const v = child(c, 'v')
      const type = c.attrs.t ?? 'n'
      let value: string | null = v === undefined ? null : textOf(v)
      if (type === 's' && value !== null) value = shared[Number(value)] ?? value
      else if (type === 'inlineStr') value = findAll(c, 't').map(textOf).join('')
      else if (type === 'b' && value !== null) value = value === '1' ? 'TRUE' : 'FALSE'
      let formula = f === undefined ? null : textOf(f) || null
      const at = parseCell(c.attrs.r ?? '')
      if (f !== undefined && f.attrs.t === 'shared' && at !== null) {
        const si = f.attrs.si ?? ''
        const master = masters.get(si)
        if (formula !== null) masters.set(si, { formula, col: at.col, row: at.row })
        else if (master !== undefined) formula = shiftFormula(master.formula, at.row - master.row, at.col - master.col)
      }
      if (value === null && formula === null) continue
      out.push({ ref: c.attrs.r ?? '', value, formula, error: type === 'e' })
    }
  }
  return out
}

export function readXlsx(pkg: OfficePackage, maxCells: number): string {
  const shared = sharedStrings(pkg)
  const sections: string[] = []
  for (const sheet of sheets(pkg)) {
    const all = cells(pkg, sheet, shared)
    const dimension = pkg.has(sheet.part) ? find(pkg.xml(sheet.part), 'dimension')?.attrs.ref : undefined
    const head = `## Sheet "${sheet.name}"${sheet.hidden ? ' (hidden)' : ''}: ${all.length} cell${all.length === 1 ? '' : 's'}${dimension === undefined ? '' : `, range ${dimension}`}`
    const shown = all.slice(0, maxCells).map((c) => {
      const value = c.value === null ? '(no computed value)' : JSON.stringify(c.value)
      return `${c.ref}: ${value}${c.formula === null ? '' : `  = ${c.formula}`}${c.error ? '  [error]' : ''}`
    })
    const more = all.length > maxCells ? [`… ${all.length - maxCells} more cells (raise maxCells to see them)`] : []
    sections.push([head, ...shown, ...more].join('\n'))
  }
  return sections.join('\n\n')
}

/** Every cell of the workbook by `Sheet!A1`. */
export function workbookCells(pkg: OfficePackage): Map<string, Cell & { sheet: string }> {
  const shared = sharedStrings(pkg)
  const all = new Map<string, Cell & { sheet: string }>()
  for (const sheet of sheets(pkg)) for (const c of cells(pkg, sheet, shared)) all.set(`${sheet.name}!${c.ref}`, { ...c, sheet: sheet.name })
  return all
}

const key = (a: CellAddress) => `${a.sheet}!${cellName(a.col, a.row)}`
const cite = (k: string) => `[${k}]`

/** `Sheet!B4`, `'My sheet'!B4` or `B4` (the first sheet) as `{ sheet, ref }`. */
export function parseTarget(pkg: OfficePackage, target: string): { sheet: string, ref: string } {
  const m = /^(?:'((?:[^']|'')+)'|([^!]+))!(\$?[A-Za-z]{1,3}\$?\d+)$/.exec(target.trim()) ?? /^()()(\$?[A-Za-z]{1,3}\$?\d+)$/.exec(target.trim())
  if (m === null) throw new Error(`"${target}" is not a cell (expected Sheet!B4)`)
  const names = sheets(pkg).map(s => s.name)
  const sheet = m[1] !== undefined && m[1] !== '' ? m[1].replace(/''/g, '\'') : m[2] !== undefined && m[2] !== '' ? m[2] : names[0] ?? ''
  if (!names.includes(sheet)) throw new Error(`no sheet "${sheet}" (sheets: ${names.join(', ')})`)
  return { sheet, ref: m[3]!.replace(/\$/g, '').toUpperCase() }
}

/**
 * How a cell is computed (its precedents, to `depth` levels) and what it feeds (every cell whose
 * formula reads it, directly or not), each line citing the cell as [Sheet!A1].
 */
export function trace(pkg: OfficePackage, target: string, depth = 3): string {
  const { sheet, ref } = parseTarget(pkg, target)
  const all = workbookCells(pkg)
  const start = `${sheet}!${ref}`
  const show = (k: string) => {
    const c = all.get(k)
    if (c === undefined) return `${cite(k)} (empty)`
    return `${cite(k)} ${c.value === null ? '(no computed value)' : JSON.stringify(c.value)}${c.formula === null ? '' : ` = ${c.formula}`}${c.error ? ' [error]' : ''}`
  }
  const lines = [`Cell ${show(start)}`, '', 'Computed from:']
  const seen = new Set([start])
  const up = (k: string, level: number) => {
    const c = all.get(k)
    if (c?.formula == null || level > depth) return
    const refs = references(c.formula, c.sheet)
    const distinct = [...new Set(refs.map(key))]
    for (const r of distinct.slice(0, 40)) {
      lines.push(`${'  '.repeat(level)}- ${show(r)}`)
      if (!seen.has(r)) { seen.add(r); up(r, level + 1) }
    }
    if (distinct.length > 40) lines.push(`${'  '.repeat(level)}- … ${distinct.length - 40} more`)
  }
  up(start, 1)
  if (lines.at(-1) === 'Computed from:') lines.push('  (an input: no formula)')
  // Who reads whom, once for the whole workbook.
  const readers = new Map<string, string[]>()
  for (const [k, c] of all) {
    if (c.formula === null) continue
    for (const r of new Set(references(c.formula, c.sheet).map(key))) (readers.get(r) ?? readers.set(r, []).get(r)!).push(k)
  }
  lines.push('', 'Feeds:')
  const fed = new Set<string>()
  const down = (k: string, level: number) => {
    for (const r of readers.get(k) ?? []) {
      if (fed.has(r)) continue
      fed.add(r)
      if (fed.size <= 60) lines.push(`${'  '.repeat(level)}- ${show(r)}`)
      down(r, level + 1)
    }
  }
  down(start, 1)
  if (fed.size === 0) lines.push('  (nothing reads it)')
  else if (fed.size > 60) lines.push(`  … ${fed.size - 60} more cells depend on it`)
  return lines.join('\n')
}

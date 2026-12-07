/**
 * Cell references inside Excel formulas: finding them (outside string literals), shifting relative
 * ones (shared formulas are stored once and copied with an offset), and expanding ranges.
 */

export interface CellAddress { readonly sheet: string, readonly col: number, readonly row: number }

export function colNumber(letters: string): number {
  let n = 0
  for (const c of letters.toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64)
  return n
}

export function colLetters(n: number): string {
  let s = ''
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s
  return s
}

export function parseCell(ref: string): { col: number, row: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref)
  return m === null ? null : { col: colNumber(m[1]!), row: Number(m[2]) }
}

export function cellName(col: number, row: number): string {
  return `${colLetters(col)}${row}`
}

// An optional sheet ('Quoted Name'! or Plain!), then a cell or range; not preceded by a letter, digit or
// dot (so names like LOG10 or decimals are not refs) and not followed by "(" (a function such as A1( never is).
const REF = /(?<![A-Za-z0-9_.])(?:('(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?\d+)(?::(\$?[A-Za-z]{1,3}\$?\d+))?(?![\w(])/g

/** Splits a formula into string literals (left alone) and code (where refs live). */
function segments(formula: string): Array<{ code: boolean, text: string }> {
  const out: Array<{ code: boolean, text: string }> = []
  let i = 0
  while (i < formula.length) {
    const q = formula.indexOf('"', i)
    if (q === -1) { out.push({ code: true, text: formula.slice(i) }); break }
    out.push({ code: true, text: formula.slice(i, q) })
    let end = q + 1
    while (end < formula.length) {
      if (formula[end] === '"' && formula[end + 1] === '"') end += 2
      else if (formula[end] === '"') break
      else end++
    }
    out.push({ code: false, text: formula.slice(q, end + 1) })
    i = end + 1
  }
  return out
}

function sheetName(raw: string | undefined, home: string): string {
  if (raw === undefined) return home
  return raw.startsWith('\'') ? raw.slice(1, -1).replace(/''/g, '\'') : raw
}

/** Every cell a formula reads, ranges expanded (capped at `limit` cells per range). */
export function references(formula: string, home: string, limit = 5000): CellAddress[] {
  const out: CellAddress[] = []
  for (const seg of segments(formula)) {
    if (!seg.code) continue
    for (const m of seg.text.matchAll(REF)) {
      const sheet = sheetName(m[1], home)
      const a = parseCell(m[2]!)
      const b = m[3] === undefined ? a : parseCell(m[3])
      if (a === null || b === null) continue
      const [c1, c2] = [Math.min(a.col, b.col), Math.max(a.col, b.col)]
      const [r1, r2] = [Math.min(a.row, b.row), Math.max(a.row, b.row)]
      let n = 0
      for (let r = r1; r <= r2 && n < limit; r++) for (let c = c1; c <= c2 && n < limit; c++, n++) out.push({ sheet, col: c, row: r })
    }
  }
  return out
}

/** The formula as it applies `dRow`/`dCol` away from where it was written: relative parts move, `$` parts stay. */
export function shiftFormula(formula: string, dRow: number, dCol: number): string {
  const one = (ref: string) => ref.replace(/^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/, (_all, cAbs: string, col: string, rAbs: string, row: string) =>
    `${cAbs}${cAbs ? col : colLetters(colNumber(col) + dCol)}${rAbs}${rAbs ? row : String(Number(row) + dRow)}`)
  return segments(formula).map(seg => !seg.code ? seg.text : seg.text.replace(REF, (_all, sheet: string | undefined, a: string, b: string | undefined) =>
    `${sheet === undefined ? '' : `${sheet}!`}${one(a)}${b === undefined ? '' : `:${one(b)}`}`)).join('')
}

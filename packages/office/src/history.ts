import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { paragraphs } from './docx.ts'
import { OfficePackage } from './package.ts'
import { deck } from './pptx.ts'
import { workbookCells } from './xlsx.ts'

/**
 * Overwrite protection and change tracking: a copy of the file before each change, kept in
 * `.office-history/<file name>/` beside it (newest 20), and a diff of what a change did, by
 * paragraph, cell or slide shape.
 */

const KEEP = 20

export function historyDir(file: string): string {
  return join(dirname(file), '.office-history', basename(file))
}

/** Copies the file into its history and returns the copy's path. */
export function snapshot(file: string, now = new Date()): string {
  const dir = historyDir(file)
  mkdirSync(dir, { recursive: true })
  const copy = join(dir, `${now.toISOString().replace(/[:.]/g, '-')}${extname(file)}`)
  copyFileSync(file, copy)
  const all = readdirSync(dir).sort()
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) rmSync(join(dir, old), { force: true })
  return copy
}

export function latestSnapshot(file: string): string | null {
  const dir = historyDir(file)
  if (!existsSync(dir)) return null
  const newest = readdirSync(dir).sort().at(-1)
  return newest === undefined ? null : join(dir, newest)
}

/** Line diff by longest common subsequence: lines only in `a` as "-", only in `b` as "+". */
function lineDiff(a: string[], b: string[]): string[] {
  if (a.length * b.length > 4_000_000) return ['(too large to compare line by line)']
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
  const out: string[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++ } else if (j < b.length && (i === a.length || dp[i]![j + 1]! >= dp[i + 1]![j]!)) out.push(`+ ${b[j++]}`)
    else out.push(`- ${a[i++]}`)
  }
  return out
}

function docxLines(pkg: OfficePackage): string[] {
  return paragraphs(pkg).map(p => `${p.style === '' ? '' : `[${p.style}] `}${p.text}`)
}

function xlsxDiff(a: OfficePackage, b: OfficePackage): string[] {
  const before = workbookCells(a)
  const after = workbookCells(b)
  const show = (c: { value: string | null, formula: string | null } | undefined) => (c === undefined ? '(empty)' : `${c.formula === null ? '' : `=${c.formula} → `}${c.value === null ? '(not computed)' : JSON.stringify(c.value)}`)
  const out: string[] = []
  for (const k of new Set([...before.keys(), ...after.keys()])) {
    const x = before.get(k)
    const y = after.get(k)
    if (x?.value === y?.value && x?.formula === y?.formula) continue
    // A formula whose saved value was cleared by an edit has not changed.
    if (x !== undefined && y !== undefined && x.formula === y.formula && y.value === null && x.formula !== null) continue
    out.push(`[${k}] ${show(x)}  ⇒  ${show(y)}`)
  }
  return out
}

function pptxDiff(a: OfficePackage, b: OfficePackage): string[] {
  const text = (pkg: OfficePackage) => deck(pkg).slides.map(s => s.shapes.flatMap(sh => sh.kind === 'table' ? sh.rows.map(r => `${sh.name}: | ${r.join(' | ')} |`) : sh.paragraphs.filter(p => p !== '').map(p => `${sh.name}: ${p}`)))
  const x = text(a)
  const y = text(b)
  const out: string[] = []
  if (x.length !== y.length) out.push(`Slides: ${x.length} ⇒ ${y.length}`)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = lineDiff(x[i] ?? [], y[i] ?? [])
    if (d.length > 0) out.push(`Slide ${i + 1}:`, ...d.map(l => `  ${l}`))
  }
  return out
}

/** What changed from `before` to `after` (two versions of one file), citing paragraphs, cells or slides. */
export function diff(before: string, after: string): string {
  const a = OfficePackage.open(before)
  const b = OfficePackage.open(after)
  if (a.kind !== b.kind) throw new Error('the two files are not the same kind')
  const lines = a.kind === 'docx' ? lineDiff(docxLines(a), docxLines(b)) : a.kind === 'xlsx' ? xlsxDiff(a, b) : pptxDiff(a, b)
  return lines.length === 0 ? 'No changes in text, cells or slides.' : lines.slice(0, 400).join('\n') + (lines.length > 400 ? `\n… ${lines.length - 400} more` : '')
}

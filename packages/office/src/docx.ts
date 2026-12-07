import type { OfficePackage } from './package.ts'
import { type XmlElement, child, elements, find, findAll } from './xml.ts'

/** A Word document as markdown: headings, lists, tables, tracked changes, comments and notes. */

function runText(node: XmlElement): string {
  let out = ''
  for (const c of elements(node)) {
    switch (c.name) {
      case 'w:t': out += c.children.filter(x => typeof x === 'string').join(''); break
      case 'w:tab': out += '\t'; break
      case 'w:br': case 'w:cr': out += '\n'; break
      case 'w:delText': out += c.children.filter(x => typeof x === 'string').join(''); break
      case 'w:noBreakHyphen': out += '-'; break
      default: break
    }
  }
  return out
}

/** A paragraph's text with insertions marked {+…+}, deletions {-…-} and comment anchors [c<id>]. */
function paragraphText(p: XmlElement): string {
  let out = ''
  const walk = (node: XmlElement) => {
    for (const c of elements(node)) {
      if (c.name === 'w:r') out += runText(c)
      else if (c.name === 'w:ins') out += `{+${inline(c)}+}`
      else if (c.name === 'w:del') out += `{-${inline(c)}-}`
      else if (c.name === 'w:commentRangeStart') out += `[c${c.attrs['w:id'] ?? ''}]`
      else if (c.name === 'w:hyperlink' || c.name === 'w:smartTag' || c.name === 'w:sdt' || c.name === 'w:sdtContent' || c.name === 'w:fldSimple') walk(c)
    }
  }
  const inline = (node: XmlElement) => findAll(node, 'w:r').map(runText).join('')
  walk(p)
  return out
}

function headingLevel(p: XmlElement): number {
  const style = find(p, 'w:pStyle')?.attrs['w:val'] ?? ''
  const m = /^heading\s*([1-6])$/i.exec(style)
  if (m) return Number(m[1])
  if (style === 'Title') return 1
  const outline = find(p, 'w:outlineLvl')?.attrs['w:val']
  return outline === undefined ? 0 : Math.min(6, Number(outline) + 1)
}

function paragraph(p: XmlElement): string {
  const text = paragraphText(p)
  const level = headingLevel(p)
  if (level > 0) return `${'#'.repeat(level)} ${text}`
  const num = find(p, 'w:numPr')
  if (num !== undefined) {
    const depth = Number(child(num, 'w:ilvl')?.attrs['w:val'] ?? 0)
    return `${'  '.repeat(depth)}- ${text}`
  }
  return text
}

function table(tbl: XmlElement): string {
  const rows = findAll(tbl, 'w:tr').map(tr => findAll(tr, 'w:tc').map(tc => findAll(tc, 'w:p').map(paragraphText).join(' ').replaceAll('|', '\\|').replaceAll('\n', ' ').trim()))
  if (rows.length === 0) return ''
  const width = Math.max(...rows.map(r => r.length))
  const pad = (r: string[]) => [...r, ...Array.from({ length: width - r.length }, () => '')]
  const line = (r: string[]) => `| ${pad(r).join(' | ')} |`
  return [line(rows[0]!), line(Array.from({ length: width }, () => '---')), ...rows.slice(1).map(line)].join('\n')
}

function blocks(body: XmlElement): string[] {
  const out: string[] = []
  for (const c of elements(body)) {
    if (c.name === 'w:p') out.push(paragraph(c))
    else if (c.name === 'w:tbl') out.push(table(c))
    else if (c.name === 'w:sdt') out.push(...blocks(child(c, 'w:sdtContent') ?? c))
  }
  return out
}

function notes(pkg: OfficePackage, main: string, suffix: string, element: string, label: string): string[] {
  const rel = pkg.rel(main, suffix)
  if (rel === undefined || !pkg.has(rel.target)) return []
  return findAll(pkg.xml(rel.target), element)
    .filter(n => Number(n.attrs['w:id'] ?? 0) > 0 || element === 'w:comment')
    .map((n) => {
      const who = n.attrs['w:author'] === undefined ? '' : ` (${n.attrs['w:author']})`
      return `- ${label}${n.attrs['w:id'] ?? ''}${who}: ${findAll(n, 'w:p').map(paragraphText).join(' ').trim()}`
    })
}

export function readDocx(pkg: OfficePackage): string {
  const main = pkg.main()
  const body = find(pkg.xml(main), 'w:body')
  const text = body === undefined ? [] : blocks(body)
  const sections = [text.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()]
  const comments = notes(pkg, main, 'comments', 'w:comment', 'c')
  if (comments.length > 0) sections.push(['## Comments', ...comments].join('\n'))
  const footnotes = notes(pkg, main, 'footnotes', 'w:footnote', 'footnote ')
  if (footnotes.length > 0) sections.push(['## Footnotes', ...footnotes].join('\n'))
  return sections.join('\n\n')
}

export interface Para { readonly n: number, readonly text: string, readonly style: string, readonly inTable: boolean }

/** Every paragraph of the body in document order, numbered from 1 (the ¶ numbers office_edit takes). */
export function bodyParagraphs(pkg: OfficePackage): XmlElement[] {
  const body = find(pkg.xml(pkg.main()), 'w:body')
  return body === undefined ? [] : findAll(body, 'w:p')
}

export function paragraphs(pkg: OfficePackage): Para[] {
  const body = find(pkg.xml(pkg.main()), 'w:body')
  if (body === undefined) return []
  const tables = new Set(findAll(body, 'w:tbl').flatMap(t => findAll(t, 'w:p')))
  return findAll(body, 'w:p').map((p, i) => ({ n: i + 1, text: paragraphText(p), style: find(p, 'w:pStyle')?.attrs['w:val'] ?? '', inTable: tables.has(p) }))
}

/** The document with each paragraph's ¶ number, style and comment anchors: the form to cite and edit by. */
export function readDocxNumbered(pkg: OfficePackage): string {
  const lines = paragraphs(pkg).map(p => `¶${p.n}${p.style === '' ? '' : ` [${p.style}]`}${p.inTable ? ' (table)' : ''} ${p.text}`)
  const main = pkg.main()
  const comments = notes(pkg, main, 'comments', 'w:comment', 'c')
  return [...lines, ...comments.length > 0 ? ['', '## Comments', ...comments] : []].join('\n')
}

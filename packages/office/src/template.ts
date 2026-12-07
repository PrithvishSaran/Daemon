import type { OfficePackage } from './package.ts'
import { EMU_PER_INCH } from './pptx.ts'
import { sheets } from './xlsx.ts'
import { type XmlElement, child, childrenNamed, elements, find, findAll } from './xml.ts'

/**
 * What a file's look is made of, so new content matches it: a deck's theme colours and fonts, its
 * layouts and their placeholders; a document's styles, page and fonts; a workbook's sheets and names.
 */

const inches = (emu: number) => `${(emu / EMU_PER_INCH).toFixed(2).replace(/\.?0+$/, '')}"`

function themePart(pkg: OfficePackage, from: string): string | undefined {
  const t = pkg.rel(from, 'theme')?.target
  return t !== undefined && pkg.has(t) ? t : undefined
}

function theme(pkg: OfficePackage, part: string | undefined): string[] {
  if (part === undefined) return []
  const root = pkg.xml(part)
  const colors = find(root, 'a:clrScheme')
  const fonts = find(root, 'a:fontScheme')
  const out: string[] = []
  if (colors !== undefined) {
    const value = (c: XmlElement) => {
      const v = find(c, 'a:srgbClr')?.attrs.val ?? find(c, 'a:sysClr')?.attrs.lastClr
      return `${c.name.slice(2)} ${v ?? '?'}`
    }
    out.push(`Theme colours (${colors.attrs.name ?? ''}): ${elements(colors).map(value).join(', ')}`)
  }
  if (fonts !== undefined) {
    const major = find(child(fonts, 'a:majorFont') ?? fonts, 'a:latin')?.attrs.typeface
    const minor = find(child(fonts, 'a:minorFont') ?? fonts, 'a:latin')?.attrs.typeface
    out.push(`Theme fonts: headings ${major ?? '?'}, body ${minor ?? '?'}`)
  }
  return out
}

function deckTemplate(pkg: OfficePackage): string {
  const main = pkg.main()
  const size = find(pkg.xml(main), 'p:sldSz')
  const lines = [`Slide size: ${inches(Number(size?.attrs.cx ?? 0))} × ${inches(Number(size?.attrs.cy ?? 0))}`]
  const masters = pkg.rels(main).filter(r => r.type.endsWith('/slideMaster'))
  for (const master of masters) {
    if (!pkg.has(master.target)) continue
    lines.push(...theme(pkg, themePart(pkg, master.target)))
    lines.push('', `Layouts of ${master.target} (use the name with office_edit add_slide):`)
    for (const rel of pkg.rels(master.target).filter(r => r.type.endsWith('/slideLayout'))) {
      if (!pkg.has(rel.target)) continue
      const root = pkg.xml(rel.target)
      const name = find(root, 'p:cSld')?.attrs.name ?? rel.target
      const phs = findAll(root, 'p:sp').map((sp) => {
        const ph = find(sp, 'p:ph')
        if (ph === undefined) return null
        const type = ph.attrs.type ?? 'body'
        if (['dt', 'ftr', 'sldNum'].includes(type)) return null
        const off = find(sp, 'a:off')
        const ext = find(sp, 'a:ext')
        const box = off && ext ? ` ${inches(Number(off.attrs.x))},${inches(Number(off.attrs.y))} ${inches(Number(ext.attrs.cx))}×${inches(Number(ext.attrs.cy))}` : ''
        return `${type}${ph.attrs.idx === undefined ? '' : `#${ph.attrs.idx}`}${box}`
      }).filter(Boolean)
      lines.push(`- "${name}": ${phs.length === 0 ? 'no placeholders' : phs.join('; ')}`)
    }
  }
  return lines.join('\n')
}

function documentTemplate(pkg: OfficePackage): string {
  const main = pkg.main()
  const lines: string[] = []
  const sect = findAll(pkg.xml(main), 'w:sectPr').at(-1)
  const pg = sect === undefined ? undefined : child(sect, 'w:pgSz')
  const mar = sect === undefined ? undefined : child(sect, 'w:pgMar')
  const tw = (v: string | undefined) => (v === undefined ? '?' : `${(Number(v) / 1440).toFixed(2).replace(/\.?0+$/, '')}"`)
  if (pg !== undefined) lines.push(`Page: ${tw(pg.attrs['w:w'])} × ${tw(pg.attrs['w:h'])}${pg.attrs['w:orient'] === 'landscape' ? ' landscape' : ''}; margins ${tw(mar?.attrs['w:top'])} top, ${tw(mar?.attrs['w:right'])} right, ${tw(mar?.attrs['w:bottom'])} bottom, ${tw(mar?.attrs['w:left'])} left`)
  lines.push(...theme(pkg, themePart(pkg, main)))
  const styles = pkg.rel(main, 'styles')?.target
  if (styles !== undefined && pkg.has(styles)) {
    const used = new Set(findAll(pkg.xml(main), 'w:pStyle').map(s => s.attrs['w:val']))
    const all = childrenNamed(pkg.xml(styles), 'w:style')
    const describe = (s: XmlElement) => {
      const id = s.attrs['w:styleId'] ?? ''
      const name = child(s, 'w:name')?.attrs['w:val'] ?? id
      const font = find(s, 'w:rFonts')?.attrs['w:ascii']
      const size = find(s, 'w:sz')?.attrs['w:val']
      return `${name}${name === id ? '' : ` (id ${id})`}${font === undefined ? '' : `, ${font}`}${size === undefined ? '' : ` ${Number(size) / 2} pt`}${used.has(id) ? ', used' : ''}`
    }
    const paragraph = all.filter(s => s.attrs['w:type'] === 'paragraph' && (child(s, 'w:qFormat') !== undefined || used.has(s.attrs['w:styleId'])))
    lines.push('', 'Paragraph styles (use the id with office_edit "style"):', ...paragraph.map(s => `- ${describe(s)}`))
    const tables = all.filter(s => s.attrs['w:type'] === 'table').map(s => child(s, 'w:name')?.attrs['w:val'] ?? '')
    if (tables.length > 0) lines.push(`Table styles: ${tables.join(', ')}`)
  }
  const numbering = pkg.rel(main, 'numbering')?.target
  if (numbering !== undefined && pkg.has(numbering)) lines.push(`Numbering definitions: ${childrenNamed(pkg.xml(numbering), 'w:num').length}`)
  return lines.join('\n')
}

function workbookTemplate(pkg: OfficePackage): string {
  const main = pkg.main()
  const lines = [`Sheets: ${sheets(pkg).map(s => `${s.name}${s.hidden ? ' (hidden)' : ''}`).join(', ')}`]
  const names = find(pkg.xml(main), 'definedNames')
  if (names !== undefined) {
    const list = childrenNamed(names, 'definedName').map(d => `${d.attrs.name} = ${d.children.join('')}`)
    if (list.length > 0) lines.push('Defined names:', ...list.map(l => `- ${l}`))
  }
  const styles = pkg.rel(main, 'styles')?.target
  if (styles !== undefined && pkg.has(styles)) {
    const fmts = findAll(pkg.xml(styles), 'numFmt').map(n => n.attrs.formatCode).filter(Boolean)
    if (fmts.length > 0) lines.push(`Custom number formats: ${fmts.join(' | ')}`)
  }
  lines.push(...theme(pkg, themePart(pkg, main)))
  return lines.join('\n')
}

export function template(pkg: OfficePackage): string {
  return pkg.kind === 'pptx' ? deckTemplate(pkg) : pkg.kind === 'docx' ? documentTemplate(pkg) : workbookTemplate(pkg)
}

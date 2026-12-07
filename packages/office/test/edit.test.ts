import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { check, formatFindings } from '../src/check.ts'
import { editFile } from '../src/edit/index.ts'
import { references, shiftFormula } from '../src/formula.ts'
import { diff, latestSnapshot } from '../src/history.ts'
import { OfficePackage } from '../src/package.ts'
import { deck } from '../src/pptx.ts'
import { findRenderer, render } from '../src/render.ts'
import { PACKAGE_JSON } from '../src/skill.ts'
import { template } from '../src/template.ts'
import { officeTools, readText } from '../src/tools.ts'
import { trace } from '../src/xlsx.ts'
import { findAll } from '../src/xml.ts'

const need = createRequire(PACKAGE_JSON)
const docx = need('docx')
const PptxGenJS = need('pptxgenjs')
const ExcelJS = need('exceljs')
const { PDFDocument, StandardFonts } = need('pdf-lib')

let dir: string
const file = (name: string) => join(dir, name)
const NOW = new Date('2026-11-24T10:00:00Z')

async function makeModel(path: string): Promise<void> {
  const book = new ExcelJS.Workbook()
  const inputs = book.addWorksheet('Inputs')
  inputs.getCell('A1').value = 'Growth'
  inputs.getCell('B1').value = 0.05
  const model = book.addWorksheet('Model')
  model.getCell('B2').value = 100
  model.getCell('B3').value = { formula: 'B2*(1+Inputs!B1)', result: 105 }
  model.getCell('B4').value = { formula: 'B3*2', result: 210 }
  model.getCell('B5').value = { formula: '"B9 is text"&B2', result: 'B9 is text100' }
  // A shared formula: written once on C2, copied down to C3:C4.
  model.getCell('C2').value = { formula: 'B2*10', result: 1000, shareType: 'shared', ref: 'C2:C4' }
  model.getCell('C3').value = { sharedFormula: 'C2', result: 1050 }
  model.getCell('C4').value = { sharedFormula: 'C2', result: 2100 }
  await book.xlsx.writeFile(path)
}

async function makeContract(path: string): Promise<void> {
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = docx
  const doc = new Document({
    sections: [{
      children: [
        new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('Services agreement')] }),
        new Paragraph({ children: [new TextRun('The supplier is liable up to '), new TextRun({ text: '$1,000,000', bold: true }), new TextRun(' per year.')] }),
        new Paragraph({ children: [new TextRun('The customer pays within 30 days. The customer may audit once.')] }),
      ],
    }],
  })
  writeFileSync(path, await Packer.toBuffer(doc))
}

async function makeTemplateDeck(path: string): Promise<void> {
  const pres = new PptxGenJS()
  pres.layout = 'LAYOUT_16x9'
  pres.defineSlideMaster({
    title: 'Title and Content',
    objects: [
      { placeholder: { options: { name: 'Title', type: 'title', x: 0.5, y: 0.3, w: 9, h: 0.9, fontSize: 30, color: '1F4E79' }, text: '' } },
      { placeholder: { options: { name: 'Body', type: 'body', x: 0.5, y: 1.4, w: 9, h: 3.6, fontSize: 18 }, text: '' } },
    ],
  })
  const s = pres.addSlide({ masterName: 'Title and Content' })
  s.addText('Agenda', { placeholder: 'Title' })
  s.addText('Market\nPlan', { placeholder: 'Body' })
  await pres.writeFile({ fileName: path })
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'daemon-office-edit-'))
  await makeModel(file('model.xlsx'))
  await makeContract(file('contract.docx'))
  await makeTemplateDeck(file('deck.pptx'))
}, 60_000)

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

describe('formulas', () => {
  it('finds references outside string literals, across sheets and in ranges', () => {
    expect(references('SUM(A1:B2)+\'My Sheet\'!C3+"D4"', 'S').map(a => `${a.sheet}!${a.col},${a.row}`)).toEqual(['S!1,1', 'S!2,1', 'S!1,2', 'S!2,2', 'My Sheet!3,3'])
    expect(references('LOG10(A1)', 'S')).toHaveLength(1)
  })

  it('shifts relative parts of a shared formula and keeps absolute ones', () => {
    expect(shiftFormula('B2*$C$1+Inputs!B$1', 2, 1)).toBe('C4*$C$1+Inputs!C$1')
  })

  it('reads shared formulas as the formula each cell runs', async () => {
    const text = await readText(file('model.xlsx'))
    expect(text).toContain('C3: "1050"  = B3*10')
    expect(text).toContain('C4: "2100"  = B4*10')
  })
})

describe('office_trace', () => {
  it('explains a cell through its precedents and lists what it feeds, with citations', () => {
    const text = trace(OfficePackage.open(file('model.xlsx')), 'Model!B4')
    expect(text).toContain('Cell [Model!B4] "210" = B3*2')
    expect(text).toContain('  - [Model!B3] "105" = B2*(1+Inputs!B1)')
    expect(text).toContain('    - [Inputs!B1] "0.05"')
    const input = trace(OfficePackage.open(file('model.xlsx')), 'Inputs!B1')
    expect(input).toContain('(an input: no formula)')
    expect(input).toMatch(/Feeds:\n {2}- \[Model!B3\]/)
    expect(input).toContain('    - [Model!B4] "210" = B3*2')
    expect(input).toContain('    - [Model!C3] "1050" = B3*10')
    expect(input).not.toContain('Model!B5')
  })
})

describe('office_template', () => {
  it('lists a deck\'s theme and layouts with their placeholders', () => {
    const text = template(OfficePackage.open(file('deck.pptx')))
    expect(text).toContain('Theme fonts: headings')
    expect(text).toMatch(/- "Title and Content": title[^;]*; body/)
  })

  it('lists a document\'s page and paragraph styles', () => {
    const text = template(OfficePackage.open(file('contract.docx')))
    expect(text).toMatch(/^Page: 8\.27" × 11\.69"/)
    expect(text).toMatch(/- Heading 1 \(id Heading1\).*used/)
  })
})

describe('office_edit: Excel', () => {
  it('changes an input, keeps formulas, clears stale values and asks Excel to recompute', () => {
    const report = editFile(file('model.xlsx'), [{ op: 'set', cell: 'Inputs!B1', value: 0.1 }, { op: 'set', cell: 'Model!D9', formula: '=SUM(B2:B4)' }], { now: NOW })
    expect(report).toContain('[Inputs!B1] 0.1')
    expect(report).toContain('4 dependent formulas will recompute')
    expect(report).toContain('[Inputs!B1] "0.05"  ⇒  "0.1"')
    expect(report).toContain('[Model!D9] (empty)  ⇒  =SUM(B2:B4) → (not computed)')
    expect(report).toMatch(/Check: (No problems found\.|1 note)/)
    const pkg = OfficePackage.open(file('model.xlsx'))
    expect(pkg.text('xl/workbook.xml')).toContain('fullCalcOnLoad="1"')
    const text = readFileSync(file('model.xlsx'))
    expect(text.length).toBeGreaterThan(0)
    const model = trace(pkg, 'Model!B4')
    expect(model).toContain('[Model!B4] (no computed value) = B3*2')
    expect(trace(pkg, 'Model!C3')).toContain('[Model!C3] (no computed value) = B3*10')
    expect(existsSync(latestSnapshot(file('model.xlsx'))!)).toBe(true)
  })
})

describe('office_edit: Word', () => {
  it('rewrites only the words that change, as tracked revisions, keeping formatting', async () => {
    const report = editFile(file('contract.docx'), [
      { op: 'replace', para: 2, text: 'The supplier is liable up to $2,000,000 per year.' },
      { op: 'find_replace', find: 'customer', replace: 'client' },
      { op: 'insert_after', para: 3, text: 'Either party may end this agreement on 60 days notice.' },
    ], { tracked: true, author: 'Reviewer', now: NOW })
    expect(report).toContain('(tracked changes)')
    const text = await readText(file('contract.docx'))
    expect(text).toContain('The supplier is liable up to {-$1,000,000-}{+$2,000,000+} per year.')
    expect(text).toContain('The {-customer-}{+client+} pays within 30 days. The {-customer-}{+client+} may audit once.')
    expect(text).toContain('{+Either party may end this agreement on 60 days notice.+}')
    const xml = OfficePackage.open(file('contract.docx')).text('word/document.xml')
    expect(xml).toMatch(/<w:ins w:id="\d+" w:author="Reviewer" w:date="2026-11-24T10:00:00Z"><w:r><w:rPr><w:b\/>(<w:bCs\/>)?<\/w:rPr><w:t xml:space="preserve">\$2,000,000<\/w:t>/)
    expect(formatFindings(check(OfficePackage.open(file('contract.docx'))))).toMatch(/^1 note\n- NOTE document: has tracked changes/)
  })

  it('edits without tracking, adds a comment and answers it in a thread', async () => {
    const plain = file('plain.docx')
    await makeContract(plain)
    editFile(plain, [{ op: 'replace', para: 1, text: 'Master services agreement' }, { op: 'comment_add', para: 3, text: 'Is 30 days right?' }], { author: 'Owner', now: NOW })
    editFile(plain, [{ op: 'comment_reply', comment: 0, text: 'Changed to 45 days.' }, { op: 'replace', para: 3, text: 'The customer pays within 45 days. The customer may audit once.' }], { now: NOW })
    editFile(plain, [{ op: 'comment_resolve', comment: 0 }], { now: NOW })
    const pkg = OfficePackage.open(plain)
    const text = await readText(plain, 400, true)
    expect(text).toContain('¶1 [Heading1] Master services agreement')
    expect(text).toContain('¶3 [c0][c1]The customer pays within 45 days.')
    expect(text).toContain('- c0 (Owner): Is 30 days right?')
    expect(text).toContain('- c1 (daemon): Changed to 45 days.')
    const ext = pkg.text('word/commentsExtended.xml')
    const parent = /w15:paraId="([0-9A-F]{8})" w15:done="1"/.exec(ext)?.[1]
    expect(parent).toBeDefined()
    expect(ext).toContain(`w15:paraIdParent="${parent}"`)
    expect(pkg.text('[Content_Types].xml')).toContain('commentsExtended+xml')
    expect(formatFindings(check(pkg))).toBe('No problems found.')
    expect(diff(latestSnapshot(plain)!, plain)).toBe('No changes in text, cells or slides.')
  })
})

describe('office_edit: PowerPoint', () => {
  it('adds a slide from the deck\'s own layout, fills its placeholders and reorders', () => {
    const report = editFile(file('deck.pptx'), [
      { op: 'add_slide', layout: 'title and content' },
      { op: 'set_text', slide: 2, shape: 'title', text: 'Market size' },
      { op: 'set_text', slide: 2, shape: 'body', text: 'TAM $4B\nSAM $1B' },
      { op: 'set_text', slide: 1, shape: 'body', text: 'Market\nPlan\nAsk' },
      { op: 'move_slide', slide: 2, to: 1 },
    ], { now: NOW })
    expect(report).toContain('added slide 2 from layout "Title and Content" (placeholders: Title 2, Content Placeholder 3)')
    expect(report).toMatch(/Slides: 1 ⇒ 2/)
    const d = deck(OfficePackage.open(file('deck.pptx')))
    expect(d.slides.map(s => s.shapes.find(x => x.placeholder === 'title')?.paragraphs.join('|'))).toEqual(['Market size', 'Agenda'])
    expect(d.slides[0]!.shapes.find(x => x.placeholder === 'body')!.box).toEqual(d.slides[1]!.shapes.find(x => x.placeholder === 'body')!.box)
    expect(d.slides[1]!.shapes.find(x => x.placeholder === 'body')!.paragraphs).toEqual(['Market', 'Plan', 'Ask'])
    expect(formatFindings(check(OfficePackage.open(file('deck.pptx'))))).toBe('No problems found.')
  })

  it('deletes a slide with its parts, and refuses a layout the deck does not have', () => {
    editFile(file('deck.pptx'), [{ op: 'delete_slide', slide: 1 }], { now: NOW })
    const pkg = OfficePackage.open(file('deck.pptx'))
    expect(deck(pkg).slides).toHaveLength(1)
    expect(formatFindings(check(pkg))).toBe('No problems found.')
    expect(() => editFile(file('deck.pptx'), [{ op: 'add_slide', layout: 'Nope' }])).toThrow(/no layout "Nope" \(layouts: .*"Title and Content"/)
  })
})

describe('PDF and diff tools', () => {
  it('reads a PDF made with pdf-lib, page by page', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    doc.addPage([612, 792]).drawText('Invoice 42 total 1,250.00', { x: 72, y: 700, size: 14, font })
    doc.addPage([612, 792]).drawText('Terms: net 30', { x: 72, y: 700, size: 12, font })
    writeFileSync(file('invoice.pdf'), await doc.save())
    const text = await readText(file('invoice.pdf'))
    expect(text).toMatch(/^PDF: 2 pages\n\n## Page 1\nInvoice 42 total 1,250\.00\n\n## Page 2\nTerms: net 30/)
  })

  it('office_diff compares with the copy kept before the last edit', async () => {
    const tool = officeTools({ base: dir, confined: true }).find(t => t.name === 'office_diff')!
    const out = String(await tool.execute({ path: 'model.xlsx' }, { signal: new AbortController().signal }))
    expect(out).toMatch(/^Changes from \.office-history[\\/]model\.xlsx[\\/].*\.xlsx to model\.xlsx:\n/)
    expect(out).toContain('[Inputs!B1] "0.05"  ⇒  "0.1"')
  })

  it('every edit kept the earlier file', () => {
    const xml = OfficePackage.open(latestSnapshot(file('contract.docx'))!).xml('word/document.xml')
    expect(findAll(xml, 'w:ins')).toHaveLength(0)
  })
})

const renderer = findRenderer()
describe.skipIf(renderer.soffice === null)('edited files open in LibreOffice', () => {
  it('converts the redlined contract, the edited deck and the edited workbook', () => {
    for (const name of ['contract.docx', 'plain.docx', 'deck.pptx', 'model.xlsx']) {
      const out = render(file(name), join(dir, `${name}-render`), renderer)
      expect(existsSync(out.pdf)).toBe(true)
    }
  }, 300_000)
})

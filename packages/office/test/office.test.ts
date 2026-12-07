import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { check, formatFindings } from '../src/check.ts'
import { OfficePackage } from '../src/package.ts'
import { findRenderer } from '../src/render.ts'
import { apply } from '../src/plugin.ts'
import { type OfficeSkillProvider, PACKAGE_JSON, readOfficeSkill } from '../src/skill.ts'
import { officeTools, readText } from '../src/tools.ts'
import { parseXml } from '../src/xml.ts'

/** Files built the way the skill teaches: through a require rooted at this package's package.json. */
const need = createRequire(PACKAGE_JSON)
const docx = need('docx')
const PptxGenJS = need('pptxgenjs')
const ExcelJS = need('exceljs')
const fflate = need('fflate')

let dir: string
const TOOLS = ['office_read', 'office_template', 'office_trace', 'office_edit', 'office_diff', 'office_check', 'office_render']

async function makeDocx(file: string): Promise<void> {
  const { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType } = docx
  const cell = (text: string) => new TableCell({ width: { size: 3000, type: WidthType.DXA }, children: [new Paragraph(text)] })
  const doc = new Document({
    numbering: { config: [{ reference: 'dots', levels: [{ level: 0, format: 'bullet', text: '•' }] }] },
    sections: [{
      properties: { page: { size: { width: 12240, height: 15840 } } },
      children: [
        new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('Quarterly report')] }),
        new Paragraph({ children: [new TextRun('Revenue grew '), new TextRun({ text: '12%', bold: true }), new TextRun(' & costs fell.')] }),
        new Paragraph({ text: 'First point', numbering: { reference: 'dots', level: 0 } }),
        new Table({ columnWidths: [3000, 3000], rows: [new TableRow({ children: [cell('Region'), cell('Sales')] }), new TableRow({ children: [cell('North'), cell('40')] })] }),
      ],
    }],
  })
  writeFileSync(file, await Packer.toBuffer(doc))
}

async function makeXlsx(file: string): Promise<void> {
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('Model')
  sheet.getCell('A1').value = 'Units'
  sheet.getCell('B1').value = 40
  sheet.getCell('B2').value = 2.5
  sheet.getCell('B3').value = { formula: 'B1*B2' }
  sheet.getCell('B4').value = { formula: 'B1/0', result: { error: '#DIV/0!' } }
  await book.xlsx.writeFile(file)
}

async function makePptx(file: string, bad: boolean): Promise<void> {
  const pres = new PptxGenJS()
  pres.layout = 'LAYOUT_16x9'
  const slide = pres.addSlide()
  slide.addText('Market overview', { x: 0.5, y: 0.3, w: 9, h: 0.8, fontSize: 32 })
  slide.addText('Three segments grew this year.', { x: 0.5, y: 1.4, w: 9, h: 1, fontSize: 18 })
  slide.addNotes('Mention the north region first.')
  if (bad) {
    const two = pres.addSlide()
    two.addText('A'.repeat(600), { x: 0.5, y: 0.5, w: 4, h: 1, fontSize: 24 })
    two.addText('Off the edge', { x: 8, y: 4.5, w: 4, h: 1, fontSize: 18 })
    two.addText('Covered title', { x: 0.6, y: 0.6, w: 3, h: 0.8, fontSize: 18 })
  }
  await pres.writeFile({ fileName: file })
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'daemon-office-'))
  await makeDocx(join(dir, 'report.docx'))
  await makeXlsx(join(dir, 'model.xlsx'))
  await makePptx(join(dir, 'good.pptx'), false)
  await makePptx(join(dir, 'bad.pptx'), true)
}, 60_000)

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

describe('xml', () => {
  it('parses attributes, entities and nesting, and refuses malformed parts', () => {
    const root = parseXml('<?xml version="1.0"?><a x="1 &amp; 2"><b>t &lt; u</b><c/></a>')
    expect(root.attrs.x).toBe('1 & 2')
    expect(root.children).toHaveLength(2)
    expect(() => parseXml('<a><b></a>')).toThrow(/closes <b>/)
    expect(() => parseXml('<a>')).toThrow(/never closed/)
  })
})

describe('office_read', () => {
  it('reads a Word document as markdown', async () => {
    const text = await readText(join(dir, 'report.docx'))
    expect(text).toContain('# Quarterly report')
    expect(text).toContain('Revenue grew 12% & costs fell.')
    expect(text).toContain('- First point')
    expect(text).toContain('| Region | Sales |')
    expect(text).toContain('| North | 40 |')
  })

  it('reads a workbook with values next to formulas', async () => {
    const text = await readText(join(dir, 'model.xlsx'))
    expect(text).toContain('## Sheet "Model"')
    expect(text).toContain('A1: "Units"')
    expect(text).toContain('B3: (no computed value)  = B1*B2')
    expect(text).toMatch(/B4: "#DIV\/0!"\s+= B1\/0\s+\[error\]/)
  })

  it('reads a deck slide by slide with positions and notes', async () => {
    const text = await readText(join(dir, 'good.pptx'))
    expect(text).toMatch(/^Deck: 1 slide, 10" × 5\.63"/)
    expect(text).toContain('## Slide 1')
    expect(text).toMatch(/\[text: .* @ 0\.5,0\.3 9×0\.8in\]\nMarket overview/)
    expect(text).toContain('Notes: Mention the north region first.')
  })
})

describe('office_check', () => {
  it('passes clean files', () => {
    expect(formatFindings(check(OfficePackage.open(join(dir, 'report.docx'))))).toBe('No problems found.')
    expect(formatFindings(check(OfficePackage.open(join(dir, 'good.pptx'))))).toBe('No problems found.')
  })

  it('finds formula errors and formulas with no computed value', () => {
    const findings = check(OfficePackage.open(join(dir, 'model.xlsx')))
    expect(findings).toContainEqual(expect.objectContaining({ level: 'error', where: 'Model!B4' }))
    expect(findings).toContainEqual(expect.objectContaining({ level: 'note', text: expect.stringMatching(/^1 formula has no computed value/) }))
  })

  it('finds overflow, shapes off the slide and overlapping text', () => {
    const text = formatFindings(check(OfficePackage.open(join(dir, 'bad.pptx'))))
    expect(text).toMatch(/ERROR slide 2, .*: extends past the slide edge/)
    expect(text).toMatch(/WARNING slide 2, .*: text likely overflows its box/)
    expect(text).toMatch(/WARNING slide 2: .* overlap/)
  })

  it('finds broken packages: a dangling relationship, malformed XML and a missing content type', () => {
    const zip = fflate.unzipSync(readFileSync(join(dir, 'report.docx')))
    zip['word/document.xml'] = fflate.strToU8(fflate.strFromU8(zip['word/document.xml']).replace('</w:body>', ''))
    zip['word/_rels/document.xml.rels'] = fflate.strToU8(fflate.strFromU8(zip['word/_rels/document.xml.rels']).replace('</Relationships>', '<Relationship Id="rIdX" Type="http://x/image" Target="media/gone.png"/></Relationships>'))
    zip['word/extra.bin'] = fflate.strToU8('x')
    const broken = join(dir, 'broken.docx')
    writeFileSync(broken, fflate.zipSync(zip))
    const text = formatFindings(check(OfficePackage.open(broken)))
    expect(text).toMatch(/ERROR word\/document\.xml: malformed XML/)
    expect(text).toMatch(/relationship rIdX points to word\/media\/gone\.png/)
    expect(text).toMatch(/ERROR word\/extra\.bin: has no content type/)
  })

  it('says plainly when a file is not an Office package', () => {
    writeFileSync(join(dir, 'fake.docx'), 'not a zip')
    expect(() => OfficePackage.open(join(dir, 'fake.docx'))).toThrow(/not a readable zip package/)
  })
})

describe('tools', () => {
  it('keeps a worker inside its worktree', async () => {
    const [read] = officeTools({ base: dir, confined: true })
    const signal = new AbortController().signal
    expect(await read!.execute({ path: 'report.docx' }, { signal })).toContain('# Quarterly report')
    await expect(read!.execute({ path: '../elsewhere.docx' }, { signal })).rejects.toThrow(/outside the working folder/)
  })

  it('office_render says how to get a renderer when there is none', async () => {
    const render = officeTools({ base: dir, confined: true, renderer: () => ({ soffice: null, pdftoppm: null }) }).find(t => t.name === 'office_render')!
    await expect(render.execute({ path: 'good.pptx' }, { signal: new AbortController().signal })).rejects.toThrow(/LibreOffice is not installed/)
  })

  it('gives workers every tool and the guide; in the app, only agents of the listed presets get the tools', async () => {
    const host = () => {
      const tools: Array<{ name: string, when?: (step: { agent?: { ctx: unknown } }) => boolean }> = []
      const providers: unknown[] = []
      const presetOf = new Map<unknown, string>([['ctx-daemon', 'daemon'], ['ctx-desk', 'daemon-desk'], ['ctx-research', 'daemon-research']])
      const services: Record<string, unknown> = {
        skills: { registerProvider: (p: () => unknown) => (providers.push(p()), () => {}) },
        agentPresets: { composedPreset: (ctx: unknown) => presetOf.get(ctx) },
      }
      return { tools, providers, ctx: { tools: { register: (t: { name: string }, o?: { when: (step: { agent?: { ctx: unknown } }) => boolean }) => (tools.push({ name: t.name, ...o }), () => {}) }, get: (name: string) => services[name] } }
    }
    const before = process.env.DAEMON_WORKTREE
    process.env.DAEMON_WORKTREE = dir
    const worker = host()
    try { apply(worker.ctx) } finally { if (before === undefined) delete process.env.DAEMON_WORKTREE; else process.env.DAEMON_WORKTREE = before }
    expect(worker.tools.map(t => t.name)).toEqual(['office_guide', ...TOOLS])
    expect(worker.tools.every(t => t.when === undefined)).toBe(true)
    const app = host()
    apply(app.ctx, { presets: ['daemon', 'daemon-research'] })
    expect(app.tools.map(t => t.name)).toEqual(TOOLS)
    const when = app.tools[0]!.when!
    expect([when({ agent: { ctx: 'ctx-daemon' } }), when({ agent: { ctx: 'ctx-research' } }), when({ agent: { ctx: 'ctx-desk' } }), when({})]).toEqual([true, true, false, false])
    const defaults = host()
    apply(defaults.ctx)
    expect(defaults.tools[0]!.when!({ agent: { ctx: 'ctx-research' } })).toBe(false)
    expect((await (app.providers[0] as OfficeSkillProvider).list()).map(s => s.name)).toEqual(['office', 'office-model-audit', 'office-data-cleanup', 'office-deck-review', 'office-doc-review'])
  })

  it('the skill points its require at this package', () => {
    const skill = readOfficeSkill()
    expect(skill.name).toBe('office')
    expect(skill.body).toContain(`createRequire('${PACKAGE_JSON.replaceAll('\\', '/')}')`)
    expect(skill.body).not.toContain('{{')
  })
})

const renderer = findRenderer()
describe.skipIf(renderer.soffice === null)('office_render with LibreOffice', () => {
  it('renders a deck to a PDF and pictures', async () => {
    const render = officeTools({ base: dir, confined: true }).find(t => t.name === 'office_render')!
    const text = String(await render.execute({ path: 'good.pptx' }, { signal: new AbortController().signal }))
    expect(text).toMatch(/PDF: good-render[\\/]good\.pdf/)
  }, 200_000)
})

describe('opening untrusted files', () => {
  it('a package that unpacks past the cap is refused before it is unpacked', async () => {
    const { zipSync } = await import('fflate')
    const { OfficePackage } = await import('../src/package.ts')
    const bomb = zipSync({ 'word/document.xml': new Uint8Array(4 * 1_048_576) }, { level: 9 })
    expect(bomb.length).toBeLessThan(64 * 1024)
    expect(() => OfficePackage.fromBytes('docx', bomb, 1_048_576)).toThrow(/unpacks to more than 1 MB/)
    expect(OfficePackage.fromBytes('docx', bomb, 8 * 1_048_576).parts()).toEqual(['word/document.xml'])
  })
})

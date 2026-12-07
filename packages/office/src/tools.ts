import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { check, formatFindings } from './check.ts'
import { readDocx, readDocxNumbered } from './docx.ts'
import { type EditOp, editFile } from './edit/index.ts'
import { diff, latestSnapshot } from './history.ts'
import { OfficePackage } from './package.ts'
import { readPptx } from './pptx.ts'
import { type Renderer, findRenderer, render } from './render.ts'
import { SKILL_NAMES, readOfficeSkill } from './skill.ts'
import { template } from './template.ts'
import { readXlsx, trace } from './xlsx.ts'

/**
 * The office tools. Paths resolve against the folder the agent works in; a worker (DAEMON_WORKTREE
 * set) cannot reach outside its Ticket's worktree through them. Edits keep a copy of the file first.
 */

export interface OfficeTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ type: 'text', text: string }>
  }
  readonly execute: (args: Record<string, unknown>, exec: { readonly signal: AbortSignal }) => Promise<unknown>
}

export interface OfficeToolOptions {
  /** The folder relative paths resolve against. */
  readonly base: string
  /** When set, no path outside `base` is accepted. */
  readonly confined: boolean
  readonly renderer?: () => Renderer
  /** Adds `office_guide`, the skills as a tool, for hosts without the skill tool (workers). */
  readonly guide?: boolean
}

function inside(options: OfficeToolOptions, path: unknown, mustExist: boolean): string {
  if (typeof path !== 'string' || path.trim() === '') throw new Error('path is required')
  const full = resolve(options.base, path)
  const rel = relative(options.base, full)
  if (options.confined && (rel.startsWith('..') || isAbsolute(rel))) throw new Error(`${path} is outside the working folder ${options.base}`)
  if (mustExist && !existsSync(full)) throw new Error(`${path} does not exist (looked at ${full})`)
  return full
}

export function resolveIn(options: OfficeToolOptions, path: unknown): string {
  return inside(options, path, true)
}

/** A PDF's text, page by page. */
async function readPdf(file: string): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf')
  const pdf = await getDocumentProxy(new Uint8Array(readFileSync(file)))
  const { totalPages, text } = await extractText(pdf, { mergePages: false })
  return [`PDF: ${totalPages} page${totalPages === 1 ? '' : 's'}`, ...(text as string[]).map((t, i) => `## Page ${i + 1}\n${t.trim()}`)].join('\n\n')
}

export async function readText(file: string, maxCells = 400, ids = false): Promise<string> {
  if (extname(file).toLowerCase() === '.pdf') return readPdf(file)
  const pkg = OfficePackage.open(file)
  if (pkg.kind === 'docx') return ids ? readDocxNumbered(pkg) : readDocx(pkg)
  return pkg.kind === 'xlsx' ? readXlsx(pkg, maxCells) : readPptx(pkg)
}

const text = (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }]
const plain = { type: 'string' }
const pathParam = { type: 'string', description: 'The .docx, .xlsx or .pptx file (or .dotx/.xltx/.potx), relative to the working folder.' }

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[], run: (args: Record<string, unknown>) => Promise<unknown> | unknown): OfficeTool {
  return { name, description, parameters: { type: 'object', properties, required }, output: { schema: plain, render: text }, execute: async args => run(args) }
}

const EDIT_ITEM = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['replace', 'insert_after', 'delete', 'style', 'find_replace', 'comment_add', 'comment_reply', 'comment_resolve', 'set_text', 'delete_shape', 'add_slide', 'delete_slide', 'move_slide', 'set'] },
    para: { type: 'integer', description: 'Word: the ¶ number from office_read with ids:true (numbers are fixed for the whole batch).' },
    text: { type: 'string', description: 'New text (replace, insert_after, comment_*, set_text; \\n separates paragraphs in set_text).' },
    style: { type: 'string', description: 'Word: a paragraph style id (office_template lists them).' },
    find: { type: 'string' },
    replace: { type: 'string' },
    comment: { type: 'integer', description: 'Word: comment number (c3 → 3).' },
    slide: { type: 'integer', description: 'PowerPoint: slide number from 1.' },
    shape: { type: 'string', description: 'PowerPoint: the shape name office_read shows.' },
    layout: { type: 'string', description: 'PowerPoint add_slide: a layout name from office_template.' },
    after: { type: 'integer', description: 'PowerPoint add_slide: put the new slide after this slide number (0 = first; default last).' },
    to: { type: 'integer', description: 'PowerPoint move_slide: new position.' },
    cell: { type: 'string', description: 'Excel set: Sheet!B4.' },
    value: { description: 'Excel set: a number, text, true/false, or null to clear.' },
    formula: { type: 'string', description: 'Excel set: a formula (with or without =); wins over value.' },
  },
  required: ['op'],
}

export function officeTools(options: OfficeToolOptions): OfficeTool[] {
  let renderer: Renderer | null = null
  const getRenderer = () => (renderer ??= (options.renderer ?? findRenderer)())
  const shown = (p: string) => relative(options.base, p) || p
  const guide = options.guide === true
    ? [tool('office_guide', `Read this before creating or editing any Word, Excel, PowerPoint or PDF file: which library and tool to use, the pitfalls that corrupt files, and the checks required before handing one over. Topics: ${SKILL_NAMES.join(', ')} (default office).`,
        { topic: { type: 'string', enum: [...SKILL_NAMES] } }, [], args => readOfficeSkill(typeof args.topic === 'string' ? args.topic : 'office').body)]
    : []
  return [
    ...guide,
    tool('office_read', 'Read a Word, Excel, PowerPoint or PDF file as text. Word: markdown with headings, lists, tables, tracked changes ({+inserted+} {-deleted-}), comments and footnotes; with ids:true, one line per paragraph with its ¶ number and style, the numbers office_edit and citations use. Excel: every cell as [ref] value = formula. PowerPoint: each slide\'s shapes by name with position and size, text, tables, alt text and notes. PDF: text per page. Cite what you report: [Sheet!B4], ¶12, slide 3 "Title 1", page 2.',
      { path: pathParam, maxCells: { type: 'integer', description: 'Excel: cells shown per sheet (default 400).' }, ids: { type: 'boolean', description: 'Word: list paragraphs with ¶ numbers.' } }, ['path'],
      args => readText(resolveIn(options, args.path), typeof args.maxCells === 'number' ? args.maxCells : 400, args.ids === true)),
    tool('office_template', 'What a file\'s look is made of, to match it: a deck\'s slide size, theme colours and fonts, and every layout with its placeholders (for office_edit add_slide); a document\'s page, margins, theme fonts and paragraph styles; a workbook\'s sheets, defined names and number formats. Read it before adding to a client or company template.',
      { path: pathParam }, ['path'], args => template(OfficePackage.open(resolveIn(options, args.path)))),
    tool('office_trace', 'Excel: how a cell is computed and what it feeds. Lists the cells its formula reads (and theirs, to depth), then every cell that depends on it, each as [Sheet!A1] value = formula. Use it to explain a number, find the root of an error (#REF!, #DIV/0!), or see what changing an input will move.',
      { path: pathParam, cell: { type: 'string', description: 'Sheet!B4 (or B4 on the first sheet).' }, depth: { type: 'integer', description: 'Levels of precedents (default 3).' } }, ['path', 'cell'],
      args => trace(OfficePackage.open(resolveIn(options, args.path)), String(args.cell), typeof args.depth === 'number' ? args.depth : 3)),
    tool('office_edit', 'Edit an existing Word, Excel or PowerPoint file in place, keeping its formatting, template and everything you do not touch. A copy of the file is kept first; the result is checked and shows what changed. Word: replace/insert_after/delete/style a ¶ (from office_read ids:true), find_replace, comment_add, comment_reply (threaded), comment_resolve; tracked:true makes every change a revision the person accepts or rejects. PowerPoint: set_text on a shape by name (keeps its fonts), delete_shape, add_slide from a layout of the deck (office_template), delete_slide, move_slide. Excel: set a cell to a value or formula; formulas stay intact, dependents recompute when the file opens. All edits in one call apply together or not at all.',
      {
        path: pathParam,
        edits: { type: 'array', items: EDIT_ITEM, description: 'The edits, applied in order.' },
        tracked: { type: 'boolean', description: 'Word: record the changes as tracked revisions.' },
        author: { type: 'string', description: 'Word: the name on revisions and comments (default daemon).' },
        output: { type: 'string', description: 'Save to this path instead of over the file.' },
      }, ['path', 'edits'],
      (args) => {
        const file = resolveIn(options, args.path)
        const output = typeof args.output === 'string' && args.output !== '' ? inside(options, args.output, false) : undefined
        if (!Array.isArray(args.edits)) throw new Error('edits must be an array')
        return editFile(file, args.edits as EditOp[], { tracked: args.tracked === true, ...typeof args.author === 'string' ? { author: args.author } : {}, ...output === undefined ? {} : { output } })
      }),
    tool('office_diff', 'What changed in a Word, Excel or PowerPoint file: by paragraph, by cell ([Sheet!A1] old ⇒ new) or by slide shape. Compares with another version (against), or by default with the copy office_edit kept before its last change. Use it to report your changes or to review someone else\'s version.',
      { path: pathParam, against: { type: 'string', description: 'The earlier version (default: the last kept copy).' } }, ['path'],
      (args) => {
        const file = resolveIn(options, args.path)
        const before = typeof args.against === 'string' && args.against !== '' ? resolveIn(options, args.against) : latestSnapshot(file)
        if (before === null) throw new Error('no earlier version: give against, or edit the file with office_edit first')
        return `Changes from ${shown(before)} to ${shown(file)}:\n${diff(before, file)}`
      }),
    tool('office_check', 'Check a Word, Excel or PowerPoint file you wrote or edited, before handing it over. Finds what stops it opening (missing parts, broken relationships, malformed XML, missing content types), formula errors and broken references (Excel), shapes past the slide edge, overlapping text and text likely overflowing its box (PowerPoint), and leftover placeholder text. Fix every ERROR; judge each WARNING; then check again.',
      { path: pathParam }, ['path'], args => formatFindings(check(OfficePackage.open(resolveIn(options, args.path))))),
    tool('office_render', 'Render a Word, Excel or PowerPoint file to a PDF and one PNG per page or slide (via LibreOffice, which also computes every formula), written to a folder beside the file. Look at the pictures to catch what text cannot show: overlaps, cut-off text, bad contrast, empty space. Says so when this machine has no LibreOffice.',
      {
        path: pathParam,
        firstPage: { type: 'integer', description: 'First page or slide to picture (1-based, default 1).' },
        lastPage: { type: 'integer', description: 'Last page or slide to picture (default the end).' },
      }, ['path'],
      (args) => {
        const file = resolveIn(options, args.path)
        const outDir = join(dirname(file), `${basename(file, extname(file))}-render`)
        const pages = { ...typeof args.firstPage === 'number' ? { first: args.firstPage } : {}, ...typeof args.lastPage === 'number' ? { last: args.lastPage } : {} }
        const done = render(file, outDir, getRenderer(), pages)
        return [
          `PDF: ${shown(done.pdf)}`,
          done.images.length === 0 ? 'No page pictures (pdftoppm is not installed); open the PDF instead.' : `Pictures (${done.images.length}): ${done.images.map(shown).join(', ')}`,
        ].join('\n')
      }),
  ]
}

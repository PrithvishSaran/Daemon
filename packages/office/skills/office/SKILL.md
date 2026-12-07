---
name: office
description: Create, edit, read, review and check Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and PDF files. Use whenever a task involves an Office document, spreadsheet, slide deck or PDF, as input or as the deliverable.
---

# Office files

An Office file is a zip of XML parts. You write new ones with JavaScript libraries that come with
daemon, change existing ones with `office_edit`, read them with `office_read`, and prove them with
`office_check` and `office_render` before handing anything over. A file that opens with a repair
prompt, or a slide with text spilling off it, is a failed deliverable even when the content is right.

## Answer with citations

When you answer a question about a file, point at where each fact comes from, so the person can
check it: `[Summary!C42]` for a cell, `¶14` for a Word paragraph (`office_read` with `ids: true`),
`slide 3, "Title 1"` for a shape, `page 2` for a PDF. To explain a number, run `office_trace` on its
cell and walk the chain it shows; to find the root of `#REF!` or `#DIV/0!`, trace the error cell
down to the first cell that is wrong.

## Change an existing file: `office_edit`, not a rebuild

Rebuilding a file someone gave you loses their template, styles, comments and everything you did not
look at. Edit it in place:

- **Word**: `office_read` with `ids: true` gives each paragraph's ¶ number. `replace` rewrites only the
  words that differ (the rest keeps its formatting); `insert_after` copies the paragraph's style
  (or give `style`, an id from `office_template`); `find_replace` for a term used throughout.
  Use `tracked: true` whenever the person will review the changes (a contract, a colleague's draft,
  "suggest edits"): each change is a revision they accept or reject. Work through comment threads
  with `comment_reply` (it lands as a reply in the thread, saying what you changed) and
  `comment_resolve`.
- **PowerPoint**: `office_template` lists the deck's layouts and their placeholders. `add_slide` with a
  layout name gives a slide in the deck's own template; fill it with `set_text` on the placeholder
  names `office_read` shows. `set_text` keeps the shape's fonts and bullets. Then `move_slide`,
  `delete_slide`, `delete_shape` as needed.
- **Excel**: `set` a cell to a value or formula. Formulas stay formulas; cells that depend on a changed
  input recompute when the file opens. Before changing an assumption, `office_trace` it so you can
  say what moves.
- Every `office_edit` keeps a copy of the file first and reports the changes and a check. Put several
  edits in one call: they apply together or not at all. `office_diff` shows the changes again later,
  or compares two versions someone sends you.
- Never write over a file the person gave you with a library re-save (`exceljs` drops charts and
  pivot tables; `docx` and `pptxgenjs` cannot open files at all). Save a new file under a new name
  when the task is to make something new from it.

## The libraries

They are installed with daemon. Load them through this require, in a CommonJS script (`build.cjs`), run with `node build.cjs`:

```js
const need = require('module').createRequire('{{OFFICE_PACKAGE}}')
const docx = need('docx')            // Word: create
const PptxGenJS = need('pptxgenjs')  // PowerPoint: create
const ExcelJS = need('exceljs')      // Excel: create, read and edit
const fflate = need('fflate')        // any of them: unzip and re-zip to edit the XML
const { PDFDocument, StandardFonts, rgb } = need('pdf-lib')  // PDF: create, merge, split, fill forms
```

Do not `npm install` them. Write the script in the working folder, keep it until the task is done
(a fix is an edit and a re-run), and do not hand it over as the deliverable.

## Pick the approach

| Task | Approach |
|---|---|
| New Word document | `docx` |
| New deck | `pptxgenjs` |
| New workbook | `exceljs` |
| Change an existing file, or build on its template | `office_edit` (above); only for what it cannot do, unzip with `fflate` and edit the XML (below) |
| Understand a file | `office_read`, `office_template`, `office_trace` |
| A PDF from a document | write the .docx, then `office_render` (needs LibreOffice) |
| A PDF from scratch, merge or split PDFs, fill a PDF form | `pdf-lib` (below) |
| Read a PDF | `office_read` |

Starter recipes for common jobs (load the one that fits): `office-model-audit` (check a financial
model), `office-data-cleanup` (fix a messy sheet), `office-deck-review` (review a deck before it
goes out), `office-doc-review` (review or redline a document).

## Word with `docx`

- Set the page size and margins explicitly in `sections[].properties.page` (twips: 1 inch = 1440). US Letter is 12240 × 15840, A4 is 11906 × 16838; use the one the person's region uses.
- Headings with `heading: HeadingLevel.HEADING_1` (not bold body text), so they become real headings and the navigation pane works.
- Lists with `numbering` configs and `numbering: { reference, level }`, never typed bullets ("• ").
- Tables: give `columnWidths` and each cell a `width` in DXA (twips), with `WidthType.DXA`; percentage widths render differently in Google Docs and LibreOffice.
- `Packer.toBuffer(doc).then(b => fs.writeFileSync('out.docx', b))`.

## PowerPoint with `pptxgenjs`

- Set `pres.layout` before adding slides. The default `LAYOUT_16x9` is 10 × 5.625 inches; `LAYOUT_WIDE` is 13.33 × 7.5. Positions are inches; anything past the edge is written, not clamped.
- Colors are six hex digits with no `#` (`'1F4E79'`); `#`, 8 digits or an empty string corrupt the file. Use `transparency` for see-through fills.
- Give every text box room: about 0.3 in of height per line at 18 pt, more for titles. Prefer fewer words and a larger box to shrinking the font below 12 pt.
- One idea per slide, a title on every slide, consistent margins (at least 0.4 in), and one theme: two fonts, one accent color.
- Pictures need `altText`. Charts through `slide.addChart` keep their data editable in PowerPoint.
- `await pres.writeFile({ fileName: 'out.pptx' })`.

## Excel with `exceljs`

- Formulas, not computed numbers: `cell.value = { formula: 'SUM(B2:B9)' }`. A total typed as a number goes stale the moment an input changes. Leave `result` out unless you computed it.
- Inputs in blue font (`0000FF`), formulas in black, links to other sheets in green, so a reader sees what they can change.
- Number formats on every numeric column (`numFmt: '#,##0.00'`, `'0.0%'`, `'yyyy-mm-dd'`); widths on every column; freeze the header row (`views: [{ state: 'frozen', ySplit: 1 }]`).
- Write two or three formulas, check them with `office_render` or by reasoning about the cells, then fill the grid.
- `await workbook.xlsx.writeFile('out.xlsx')`. Open an existing one with `await workbook.xlsx.readFile(path)`.

## Editing the XML of an existing file

```js
const fs = require('fs')
const zip = fflate.unzipSync(fs.readFileSync('in.docx'))
let xml = fflate.strFromU8(zip['word/document.xml'])
xml = xml.replace('old text', 'new text')   // or a careful string edit of the element
zip['word/document.xml'] = fflate.strToU8(xml)
fs.writeFileSync('out.docx', fflate.zipSync(zip))
```

- Main parts: `word/document.xml`; `ppt/slides/slideN.xml` (order is `ppt/presentation.xml` `<p:sldIdLst>`); `xl/worksheets/sheetN.xml` with text in `xl/sharedStrings.xml`.
- Word splits text across runs (`<w:r><w:t>`): a phrase may not appear in one piece. Read the paragraph's runs and rewrite the whole paragraph's runs when needed, keeping the first run's `<w:rPr>`.
- Escape `&`, `<`, `>` in text you insert. Keep `xml:space="preserve"` on `<w:t>` with leading or trailing spaces.
- A new part needs its relationship (`_rels/….rels`) and its content type (`[Content_Types].xml`); a removed one needs both gone. `office_check` finds the ones you missed.
- Tracked changes: wrap insertions in `<w:ins w:id="…" w:author="daemon" w:date="…">` and deletions in `<w:del>` with `<w:delText>` when the person asked for changes they can review.

## PDF with `pdf-lib`

- New page: `const doc = await PDFDocument.create(); const page = doc.addPage([612, 792])` (points; US
  Letter; A4 is 595 × 842). Embed a font (`await doc.embedFont(StandardFonts.Helvetica)`) and wrap text
  yourself: `font.widthOfTextAtSize(text, size)` tells you when a line is full. Standard fonts cover
  Latin text only; for other scripts embed a TTF with `doc.embedFont(bytes)`.
- For anything with real layout (headings, tables, lists), write a .docx and render it to PDF instead.
- Merge: `copyPages` from each source into a new document. Split: copy a page range out.
- Forms: `doc.getForm()`, then `getTextField(name).setText(...)`, `getCheckBox(name).check()`;
  `form.getFields().map(f => f.getName())` lists the names. `form.flatten()` only when asked.
- `fs.writeFileSync('out.pdf', await doc.save())`; then `office_read` it to proofread.

## Prove it before you hand it over (required)

1. `office_check` on the file. Fix every ERROR. For each WARNING, fix it or know why it is fine.
2. `office_read` the file and proofread it: everything asked for is there, in order, no typos, no placeholder text, numbers right.
3. `office_render` when it says a renderer exists, and look at the pictures: overlaps, text cut off or overflowing, unreadable contrast, crowded or empty slides. Your first render usually has a few real problems; fix them, re-render only what changed, and stop when it is clean.
4. Say in your answer what you checked and how (for example: "office_check clean; rendered all 8 slides and fixed an overflowing title on slide 3"). If there was no renderer, say the layout was checked by `office_check` only.

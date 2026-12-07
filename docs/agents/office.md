# @daemon/office

## Summary

Office files for daemon's agents, built on the same pattern as Claude's office skills:

- **A skill** loaded only when needed (`skills/office/SKILL.md`): which library to use, the mistakes that corrupt files, and a required check before anything is handed over.
- **Authoring libraries** that ship with daemon: `docx`, `pptxgenjs`, `exceljs`, and `fflate` for editing the XML directly.
- **Tools** that read, trace, edit, diff, check and render a file, and read PDFs (`unpdf`); `pdf-lib` writes them.

It is plain Node, with no Python and no LibreOffice required. Only rendering needs LibreOffice.

| Tool | What it does |
|---|---|
| `office_read` | Word as markdown (tracked changes, comments, footnotes) or, with `ids`, one ¶-numbered line per paragraph; Excel cells as value = formula (shared formulas resolved); PowerPoint shapes with boxes, text, notes; PDF text per page |
| `office_template` | A deck's theme and layouts with placeholders; a document's page, fonts and styles; a workbook's sheets, names and number formats |
| `office_trace` | Excel precedents and dependents of a cell, cited as [Sheet!A1] |
| `office_edit` | In-place edits that keep the template: Word replace/insert/delete/style/find_replace (minimal, optionally tracked revisions), comment add/reply (threaded via commentsExtended)/resolve; PowerPoint set_text, delete_shape, add_slide from a layout, delete/move slide; Excel set value or formula in the sheet XML (stale dependents cleared, fullCalcOnLoad, calcChain dropped). Keeps a copy in `.office-history/` first; all edits or none; reports a diff and a check |
| `office_diff` | Changes by paragraph, cell or slide shape, against the last kept copy or another version |
| `office_check` | Errors, warnings and notes (structure, formula errors, slide geometry, overflow estimate, placeholder text) |
| `office_render` | PDF plus `page-N.png` via LibreOffice and pdftoppm |
| `office_guide` | Workers only: the skills' text (`topic`: office, office-model-audit, office-data-cleanup, office-deck-review, office-doc-review) |

## Use this package

| Host | How it is mounted |
|---|---|
| App (dsh host) | An add-on: its own dsh bundle (`cordis.patch.yml`, `dsh.bundle.platforms` linux/win32/darwin), added to the `daemon` profile once by the installer and turned on or off on the app's **Plugins** page. Its row registers the tools once with a per-step condition: only agents whose preset is in `presets` (default `daemon`, `daemon-ops`) see them, never the Desk or Router. The skills go to the host's skill catalog |
| Workers (hands) | The same bundle, added to the `daemon-hands` profile once. With `DAEMON_WORKTREE` set it registers every tool plus `office_guide`, confined to the worktree |

The skill tells agents to load the libraries through
`require('module').createRequire('<this package>/package.json')`. The real path is substituted
when the skill is loaded, so the require works from any worktree.

| File | Owns |
|---|---|
| `src/xml.ts` | A strict small XML reader; parsing a part also checks that it is well formed |
| `src/package.ts` | The zip, its parts and relationships, and the main part |
| `src/docx.ts` · `src/xlsx.ts` · `src/pptx.ts` | The readers |
| `src/check.ts` | The checks |
| `src/render.ts` | LibreOffice and pdftoppm |
| `src/tools.ts` · `src/plugin.ts` · `src/skill.ts` | The dsh surface |

## Known limitations

- There is no formula recalculation without LibreOffice. A workbook written by `exceljs` has formulas but no saved values: Excel computes them on open, and `office_check` reports how many are uncomputed.
- Overflow is an estimate, based on the font size, box size and an average glyph width of 0.5 em. A render settles it.
- Legacy `.doc`, `.xls` and `.ppt` files are refused.
- Shapes inside groups are read, but not checked for position (group transforms are not applied).
- Possible follow-up: the dsh web app already mounts `@deepseek-ai/dsh-office-to-pdf`, which converts with a bundled LibreOffice engine (native or WASM). `office_render` could use it in the app chat when no `soffice` is installed. It returns a PDF only, so page pictures would still need a rasterizer.
- Rendering on Linux needs, once: `apt install libreoffice-core-nogui libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui poppler-utils fonts-liberation fonts-crosextra-carlito fonts-crosextra-caladea` (the last two are metric matches for Calibri and Cambria).

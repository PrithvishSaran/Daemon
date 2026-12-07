import { writeFileSync } from 'node:fs'
import { check, formatFindings } from '../check.ts'
import { diff, snapshot } from '../history.ts'
import { OfficePackage } from '../package.ts'
import { type DocxOp, DocxEditor } from './docx.ts'
import { type PptxOp, PptxEditor } from './pptx.ts'
import { type XlsxOp, XlsxEditor } from './xlsx.ts'

export type EditOp = DocxOp | PptxOp | XlsxOp

export interface EditOptions {
  /** Word only: every change as a tracked revision. */
  readonly tracked?: boolean
  readonly author?: string
  /** Write here instead of over the file. */
  readonly output?: string
  readonly now?: Date
}

/**
 * Applies a batch of edits: a copy of the file goes into its history first, then all edits apply
 * (or none: the file is written only when every one succeeded), then the result is checked and
 * diffed against the copy.
 */
export function editFile(file: string, ops: readonly EditOp[], options: EditOptions = {}): string {
  if (ops.length === 0) throw new Error('no edits given')
  const pkg = OfficePackage.open(file)
  const now = options.now ?? new Date()
  let done: string[]
  if (pkg.kind === 'docx') {
    const editor = new DocxEditor(pkg, { tracked: options.tracked === true, author: options.author ?? 'daemon', date: now.toISOString().replace(/\.\d+Z$/, 'Z') })
    for (const op of ops) editor.apply(op as DocxOp)
    editor.save()
    done = editor.done
  } else if (pkg.kind === 'pptx') {
    const editor = new PptxEditor(pkg)
    for (const op of ops) editor.apply(op as PptxOp)
    done = editor.done
  } else {
    const editor = new XlsxEditor(pkg)
    for (const op of ops) editor.apply(op as XlsxOp)
    editor.save()
    done = editor.done
  }
  const target = options.output ?? file
  const backup = options.output === undefined ? snapshot(file, now) : file
  writeFileSync(target, pkg.bytes())
  const findings = check(OfficePackage.open(target))
  return [
    `Edited ${target}${options.tracked === true && pkg.kind === 'docx' ? ' (tracked changes)' : ''}:`,
    ...done.map(d => `- ${d}`),
    options.output === undefined ? `Backup of the file before: ${backup}` : '',
    '',
    'Changes:',
    diff(backup, target),
    '',
    `Check: ${formatFindings(findings)}`,
  ].filter((l, i, all) => l !== '' || all[i - 1] !== '').join('\n')
}

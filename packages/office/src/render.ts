import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Pictures of a file as Office would show it: LibreOffice converts it to PDF (computing every formula),
 * then pdftoppm cuts one PNG per page or slide. Both are optional programs; without LibreOffice
 * there is no render, and the tool says how to get one.
 */

export interface Renderer { readonly soffice: string | null, readonly pdftoppm: string | null }

const WINDOWS_SOFFICE = ['C:\\Program Files\\LibreOffice\\program\\soffice.exe', 'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe']

function runs(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { timeout: 30_000, stdio: 'ignore', windowsHide: true })
  return result.error === undefined
}

export function findRenderer(env: NodeJS.ProcessEnv = process.env): Renderer {
  const candidates = [env.DAEMON_SOFFICE, 'soffice', 'libreoffice', ...process.platform === 'win32' ? WINDOWS_SOFFICE : []].filter((c): c is string => typeof c === 'string' && c !== '')
  const soffice = candidates.find(c => (c.includes('/') || c.includes('\\') ? existsSync(c) : runs(c, ['--version']))) ?? null
  const pdftoppm = runs('pdftoppm', ['-v']) ? 'pdftoppm' : null
  return { soffice, pdftoppm }
}

export const NO_RENDERER = 'No renderer on this machine: LibreOffice is not installed. Rely on office_read and office_check, or ask the owner to install it (Linux: apt install libreoffice-core-nogui libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui poppler-utils; Windows: the LibreOffice installer).'

export interface Rendered { readonly pdf: string, readonly images: readonly string[] }

/** Renders `file` into `outDir` (emptied first); pages are 1-based and inclusive. */
export function render(file: string, outDir: string, renderer: Renderer, pages?: { first?: number, last?: number }, dpi = 60): Rendered {
  if (renderer.soffice === null) throw new Error(NO_RENDERER)
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  // A profile of its own: LibreOffice refuses to start beside another instance using the default one.
  const profile = join(tmpdir(), `daemon-office-lo-${process.pid}`)
  const converted = spawnSync(renderer.soffice, [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', outDir, file], { timeout: 180_000, encoding: 'utf8', windowsHide: true })
  const pdf = join(outDir, `${basename(file, extname(file))}.pdf`)
  if (!existsSync(pdf)) throw new Error(`LibreOffice did not produce a PDF: ${(converted.stderr || converted.stdout || String(converted.error ?? 'no output')).trim().slice(0, 400)}`)
  if (renderer.pdftoppm === null) return { pdf, images: [] }
  const range = [...pages?.first === undefined ? [] : ['-f', String(pages.first)], ...pages?.last === undefined ? [] : ['-l', String(pages.last)]]
  spawnSync(renderer.pdftoppm, ['-png', '-r', String(dpi), ...range, pdf, join(outDir, 'page')], { timeout: 180_000, windowsHide: true })
  const images = readdirSync(outDir).filter(f => /^page-\d+\.png$/.test(f)).sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0])).map(f => join(outDir, f))
  return { pdf, images }
}

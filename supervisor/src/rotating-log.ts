import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** Appends to `file`; past `maxBytes` it shifts `file` → `file.1` → … → `file.<files-1>` and drops the oldest. */
export class RotatingLog {
  private readonly file: string
  private readonly maxBytes: number
  private readonly files: number
  private size: number

  constructor(file: string, options: { maxBytes: number, files: number }) {
    this.file = file
    this.maxBytes = options.maxBytes
    this.files = options.files
    mkdirSync(dirname(file), { recursive: true })
    this.size = existsSync(file) ? statSync(file).size : 0
  }

  write(text: string): void {
    const bytes = Buffer.byteLength(text)
    if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate()
    appendFileSync(this.file, text)
    this.size += bytes
  }

  private rotate(): void {
    rmSync(`${this.file}.${this.files - 1}`, { force: true })
    for (let i = this.files - 2; i >= 1; i--) {
      if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`)
    }
    renameSync(this.file, `${this.file}.1`)
    this.size = 0
  }
}

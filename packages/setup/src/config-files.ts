import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Document, isMap, isSeq, parseDocument } from 'yaml'

/**
 * Small, careful edits to the files setup owns a part of. Each edit keeps everything else in the
 * file (other rows, comments), so the owner's own changes survive running setup again.
 */

/**
 * Inserts or replaces one row (matched by `id`) in a dsh patch file: a YAML list of rows. dsh
 * replaces a patched row's whole config, so `row` must be complete.
 */
export function upsertPatchRow(file: string, row: { id: string, name: string, config: Record<string, unknown> }): void {
  const doc = existsSync(file) ? parseDocument(readFileSync(file, 'utf8')) : new Document([])
  if (doc.contents === null || !isSeq(doc.contents)) doc.contents = doc.createNode([]) as typeof doc.contents
  const list = doc.contents as unknown as { items: unknown[] }
  const node = doc.createNode(row)
  const index = list.items.findIndex(item => isMap(item) && item.get('id') === row.id)
  if (index >= 0) list.items[index] = node
  else list.items.push(node)
  write(file, doc.toString())
}

/** Reads one row's config from a dsh patch file, if present. */
export function readPatchRowConfig(file: string, id: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined
  const rows = parseDocument(readFileSync(file, 'utf8')).toJS() as Array<{ id?: string, config?: Record<string, unknown> }> | null
  return Array.isArray(rows) ? rows.find(r => r.id === id)?.config : undefined
}

/** Sets top-level keys of a YAML mapping file (e.g. `gateway.yaml`), keeping the rest and its comments. */
export function setYamlKeys(file: string, values: Record<string, unknown>): void {
  const doc = existsSync(file) ? parseDocument(readFileSync(file, 'utf8')) : new Document({})
  if (doc.contents === null || !isMap(doc.contents)) doc.contents = doc.createNode({}) as typeof doc.contents
  for (const [key, value] of Object.entries(values)) doc.set(key, doc.createNode(value))
  write(file, doc.toString())
}

export function readYaml(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  const value = parseDocument(readFileSync(file, 'utf8')).toJS() as unknown
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

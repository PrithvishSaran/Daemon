import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'

/**
 * Host row `daemon-openui`: serves the show_ui card's renderer (`lib/renderer.{js,css}`) on dsh's `/api`
 * route, whose `connection/request` waterfall has already checked the session cookie, Host and Origin.
 * The browser half, `lib/client.js`, which dsh attaches to this row by package name, fetches both once
 * per page and posts them into each card's sandboxed iframe (it has an opaque origin, so it cannot load
 * them itself).
 */

export const name = 'daemon-openui'

export const RENDERER_PREFIX = '/api/daemon-openui/'

const FILES = {
  'renderer.js': 'text/javascript; charset=utf-8',
  'renderer.css': 'text/css; charset=utf-8',
} as const

interface Asset {
  readonly type: string
  readonly mtimeMs: number
  readonly etag: string
  readonly plain: Buffer
  readonly gzip: Buffer
}

const assets = new Map<string, Asset>()

/** The file as served, read again when a rebuild changes it. */
function asset(file: keyof typeof FILES): Asset {
  const url = new URL(`../lib/${file}`, import.meta.url)
  const { mtimeMs } = statSync(url)
  let found = assets.get(file)
  if (found?.mtimeMs !== mtimeMs) {
    const plain = readFileSync(url)
    found = { type: FILES[file], mtimeMs, etag: `"${createHash('sha256').update(plain).digest('hex').slice(0, 16)}"`, plain, gzip: gzipSync(plain) }
    assets.set(file, found)
  }
  return found
}

/** Answer one request under {@link RENDERER_PREFIX}; GET and HEAD only. */
export function serveRenderer(req: IncomingMessage, res: ServerResponse): void {
  const file = new URL(req.url ?? '/', 'http://app').pathname.slice(RENDERER_PREFIX.length)
  if (!Object.hasOwn(FILES, file) || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
    return
  }
  const found = asset(file as keyof typeof FILES)
  const headers: Record<string, string> = { 'content-type': found.type, 'cache-control': 'no-cache', etag: found.etag, 'x-content-type-options': 'nosniff', vary: 'accept-encoding' }
  if (req.headers['if-none-match'] === found.etag) {
    res.writeHead(304, headers).end()
    return
  }
  const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))
  const body = gzip ? found.gzip : found.plain
  res.writeHead(200, { ...headers, ...gzip ? { 'content-encoding': 'gzip' } : {}, 'content-length': String(body.length) })
  res.end(req.method === 'HEAD' ? undefined : body)
}

type Next = () => Promise<void>
interface RequestEvents {
  on(event: 'connection/request', listener: (req: IncomingMessage, res: ServerResponse, next: Next) => Promise<void>): () => void
}

export function apply(ctx: Context): void {
  ;(ctx as unknown as RequestEvents).on('connection/request', async (req, res, next) => {
    if (!(req.url ?? '').startsWith(RENDERER_PREFIX)) return next()
    serveRenderer(req, res)
  })
}

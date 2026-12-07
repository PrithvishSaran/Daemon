import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, statSync, truncateSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { resolvePaths } from '@daemon/contract'
import type { Context } from '@deepseek-ai/cordis'
import { browserPaths, readEndpoint } from './paths.ts'

/**
 * Host half: keeps the browser service running beside the dsh host and carries the Browser page's
 * requests to it. dsh's `/api` route has already checked the app's session cookie by the time
 * `connection/request` reaches this.
 */

export const name = 'daemon-browser'

export const API_PREFIX = '/api/daemon-browser/'

const RESTART_MIN_MS = 2000
const RESTART_MAX_MS = 60_000
/** A run this long counts as healthy, so the next crash restarts quickly again. */
const HEALTHY_MS = 60_000
const MAX_LOG_BYTES = 5 * 1_048_576

type Next = () => Promise<void>
interface RequestEvents {
  on(event: 'connection/request', listener: (req: IncomingMessage, res: ServerResponse, next: Next) => Promise<void>): () => void
}

/** Sends one Browser page request on to the service, streaming the answer back. */
function relay(req: IncomingMessage, res: ServerResponse, osHome: string): void {
  const endpoint = readEndpoint(osHome)
  if (endpoint === null) {
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'The browser service is starting.' }))
    return
  }
  const path = `/view/${(req.url ?? '').slice(API_PREFIX.length)}`
  const upstream = request({
    host: '127.0.0.1', port: endpoint.port, path, method: req.method,
    headers: { 'authorization': `Bearer ${endpoint.token}`, ...req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {} },
  }, (reply) => {
    res.writeHead(reply.statusCode ?? 502, reply.headers)
    reply.pipe(res)
  })
  upstream.on('error', () => {
    if (res.headersSent) res.destroy()
    else res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'The browser service is not reachable.' }))
  })
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

export function apply(ctx: Context): void {
  const paths = resolvePaths()
  const browser = browserPaths(paths.osHome)
  mkdirSync(browser.dir, { recursive: true, mode: 0o700 })
  let child: ChildProcess | undefined
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let delay = RESTART_MIN_MS

  const start = () => {
    try {
      if (statSync(browser.logFile).size > MAX_LOG_BYTES) truncateSync(browser.logFile)
    } catch {
      // No log yet.
    }
    const log = openSync(browser.logFile, 'a', 0o600)
    const startedAt = Date.now()
    child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))], { stdio: ['pipe', log, log], windowsHide: true, env: process.env })
    closeSync(log)
    child.once('exit', () => {
      if (stopped) return
      delay = Date.now() - startedAt >= HEALTHY_MS ? RESTART_MIN_MS : Math.min(delay * 2, RESTART_MAX_MS)
      ctx.logger.warn('daemon browser: the service stopped; restarting in %d s', Math.round(delay / 1000))
      timer = setTimeout(start, delay)
    })
  }

  start()
  ;(ctx as unknown as RequestEvents).on('connection/request', async (req, res, next) => {
    if (!(req.url ?? '').startsWith(API_PREFIX)) return next()
    relay(req, res, paths.osHome)
  })
  ctx.effect(() => () => {
    stopped = true
    clearTimeout(timer)
    // Closing stdin asks the service to shut its browsers down cleanly.
    child?.stdin?.end()
  })
}

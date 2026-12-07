import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type DaemonPaths, type MethodName, type MethodParams, type MethodResult, PlatformChangeSchema } from '@daemon/contract'
import { KernelClient, KernelError, ZipTooLarge, zipFolder } from '@daemon/core'

/**
 * `/api/daemon/*` inside the dsh app. dsh's `/api` route has already checked the browser's session
 * cookie, Host and Origin before its `connection/request` waterfall reaches this, so every caller is
 * someone the app itself lets in: the owner, as with the app's own shell and files. Secrets go in
 * and never come back out (the kernel answers which are set, never their values).
 */

export const API_PREFIX = '/api/daemon/'

export type KernelCall = <M extends MethodName>(method: M, params: MethodParams<M>) => Promise<MethodResult<M>>

/** One connection per call: a kernel restart costs one failed request, never a hung one. */
export function kernelCall(paths: DaemonPaths): KernelCall {
  return async (method, params) => {
    const client = await KernelClient.connectTo(paths, 2000)
    try {
      return await client.call(method, params)
    } finally {
      client.close()
    }
  }
}

const MAX_BODY = 64 * 1024

export async function handleDaemonApi(req: IncomingMessage, res: ServerResponse, call: KernelCall): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://app').pathname.slice(API_PREFIX.length)
  try {
    if (req.method === 'GET' && path === 'platforms') return send(res, 200, await call('gateway.platforms', {}))
    if (req.method === 'POST' && path === 'platforms') {
      const change = PlatformChangeSchema.safeParse(await readBody(req))
      if (!change.success) return send(res, 400, { error: 'expected {"platform", "enabled"?, "settings"?, "secrets"?}' })
      return send(res, 200, await call('gateway.platformApply', { change: change.data, actor: 'owner:app' }))
    }
    if (req.method === 'GET' && path === 'board') return send(res, 200, await call('console.board', {}))
    if (req.method === 'GET' && path === 'learning') return send(res, 200, await call('console.learning', {}))
    if (req.method === 'GET' && path === 'runs') return send(res, 200, await call('console.runs', {}))
    if (req.method === 'GET' && path === 'machines') return send(res, 200, await call('console.machines', {}))
    if (req.method === 'POST' && path === 'pair') {
      const body = await readBody(req)
      const name = typeof body?.name === 'string' && body.name !== '' ? body.name : null
      return send(res, 200, await call('sites.pair', { name }))
    }
    if (req.method === 'GET' && path === 'files') return await sendTicketFiles(req, res, call)
    // "This account is me" in Settings > Daemon > Chat platforms.
    if (req.method === 'POST' && path === 'owner-account') {
      const body = await readBody(req)
      if (typeof body?.accountId !== 'string' || body.accountId.length > 220) return send(res, 400, { error: 'expected {"accountId": "<platform>:<id>"}' })
      return send(res, 200, await call('identity.claimOwner', { accountId: body.accountId, actor: 'owner:app' }))
    }
    if (req.method === 'GET' && path === 'trace') {
      const query = (new URL(req.url ?? '/', 'http://app').searchParams.get('q') ?? '').trim().slice(0, 200)
      if (!query) return send(res, 400, { error: 'type a Ticket, message or Person to search' })
      return send(res, 200, await call('panel.trace', { query }))
    }
    if (req.method === 'POST' && path === 'switch') {
      const body = await readBody(req)
      if ((body?.kind !== 'routine' && body?.kind !== 'watch') || typeof body.id !== 'string' || typeof body.on !== 'boolean') return send(res, 400, { error: 'expected {"kind": "routine"|"watch", "id", "on"}' })
      return send(res, 200, await call('console.switch', { kind: body.kind, id: body.id, on: body.on }))
    }
    // A card's button, pressed as the owner's web chat (the same press as from any chat platform).
    if (req.method === 'POST' && path === 'press') {
      const body = await readBody(req)
      if (typeof body?.button !== 'string' || body.button === '' || body.button.length > 64) return send(res, 400, { error: 'expected {"button": "<button id>"}' })
      await call('web.post', { id: randomUUID(), button: body.button })
      return send(res, 200, { ok: true })
    }
    if (req.method === 'GET' && path === 'settings') return send(res, 200, await call('policy.view', {}))
    if (req.method === 'POST' && path === 'settings') {
      const body = await readBody(req)
      const patch = body?.patch
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return send(res, 400, { error: 'expected {"patch": {...}, "summary"?}' })
      const summary = typeof body?.summary === 'string' && body.summary.trim() !== '' ? body.summary.trim().slice(0, 300) : 'changed in Settings'
      return send(res, 200, await call('policy.changeApply', { patch: patch as Record<string, unknown>, summary, actor: 'owner:app' }))
    }
    return send(res, 404, { error: 'not found' })
  } catch (error) {
    // A refusal is the kernel's reason, worded for the owner; anything else means the kernel is down.
    if (error instanceof KernelError) return send(res, 400, { error: error.message.slice(error.code.length + 2) })
    if (error instanceof BodyError) return send(res, 400, { error: error.message })
    return send(res, 503, { error: `daemon's kernel is not reachable: ${error instanceof Error ? error.message : String(error)}` })
  }
}

/** Bigger work folders are left on the machine: a browser download held in memory has to stay small. */
const MAX_ZIP_BYTES = 200 * 1_048_576

/** A Ticket's work folder as a `.zip` download, when that folder is on this machine. */
async function sendTicketFiles(req: IncomingMessage, res: ServerResponse, call: KernelCall): Promise<void> {
  const ticketId = (new URL(req.url ?? '/', 'http://app').searchParams.get('ticket') ?? '').trim()
  if (!/^[0-9a-f-]{8,64}$/.test(ticketId)) return send(res, 400, { error: 'expected ?ticket=<Ticket id>' })
  const where = await call('tickets.files', { ticketId })
  if (!where.local || where.path === null) return send(res, 409, { error: `Those files are on ${where.site}; the app can only download work done on this machine.` })
  if (!existsSync(where.path)) return send(res, 404, { error: 'That work has no folder on this machine (nothing was written, or it was cleaned up).' })
  let zip: ReturnType<typeof zipFolder>
  try {
    zip = zipFolder(where.path, { maxBytes: MAX_ZIP_BYTES })
  } catch (error) {
    if (error instanceof ZipTooLarge) return send(res, 413, { error: `The folder holds ${error.message}; ask daemon to pack just what you need.` })
    throw error
  }
  if (zip.files === 0) return send(res, 404, { error: 'That work left no files (it only read or ran commands).' })
  const file = `${where.title.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'daemon-work'}.zip`
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-disposition': `attachment; filename="${file}"`,
    'content-length': String(zip.bytes.length),
    'cache-control': 'no-store',
    'x-daemon-files': String(zip.files),
  })
  res.end(zip.bytes)
}

class BodyError extends Error {}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new BodyError('request too large')
    chunks.push(chunk)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    throw new BodyError('expected a JSON body')
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

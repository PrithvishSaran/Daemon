import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolvePaths } from '@daemon/contract'
import type { Context } from '@deepseek-ai/cordis'
import { API_PREFIX, handleDaemonApi, kernelCall } from './api.ts'

/**
 * Host half of daemon's console in its dsh app. Serves `/api/daemon/*` for Settings > Daemon (the
 * browser half, `lib/client.js`, which dsh attaches to this row by package name) through dsh's
 * authenticated `connection/request` waterfall; every other request passes on untouched.
 */

export const name = 'daemon-console'

type Next = () => Promise<void>
interface RequestEvents {
  on(event: 'connection/request', listener: (req: IncomingMessage, res: ServerResponse, next: Next) => Promise<void>): () => void
}

export function apply(ctx: Context): void {
  const call = kernelCall(resolvePaths())
  ;(ctx as unknown as RequestEvents).on('connection/request', async (req, res, next) => {
    if (!(req.url ?? '').startsWith(API_PREFIX)) return next()
    await handleDaemonApi(req, res, call)
  })
}

import { codexGrant } from '@daemon/broker/grant'
import type { Context } from '@deepseek-ai/cordis'
import { type ConfigEditorLike, applyListing } from './apply.ts'
import { fetchListing } from './codex.ts'

/**
 * Host plugin: keeps the Codex route's models equal to what the signed-in account is offered. The
 * change goes through dsh's ConfigEditor, so it is validated, saved in the profile and applied live.
 */

export const name = 'daemon-models'
export const inject = ['configEditor', 'credentials']

const FIRST_REFRESH_MS = 10_000
const REFRESH_MS = 6 * 3_600_000
const RETRY_MS = 15 * 60_000
const REQUEST_TIMEOUT_MS = 30_000

export function apply(ctx: Context): void {
  const editor = (ctx as unknown as { configEditor: ConfigEditorLike }).configEditor
  const grant = codexGrant(ctx)
  let etag: string | null = null
  let timer: NodeJS.Timeout | undefined
  const stop = new AbortController()

  const refresh = async (): Promise<number> => {
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      const listing = await fetchListing(await grant(), etag, signal)
      if (listing.kind === 'unchanged') return REFRESH_MS
      const changed = await applyListing(editor, listing)
      etag = listing.etag
      if (changed) ctx.logger.info('daemon models: the account offers %d models; the list is updated', listing.models.length)
      return REFRESH_MS
    } catch (error) {
      // No sign-in yet, or the network is down: the list in force stays, and this tries again.
      if (!stop.signal.aborted) ctx.logger.warn('daemon models: %s', error instanceof Error ? error.message : String(error))
      return RETRY_MS
    }
  }

  const schedule = (delay: number) => {
    timer = setTimeout(() => void refresh().then((next) => {
      if (!stop.signal.aborted) schedule(next)
    }), delay)
    timer.unref()
  }

  schedule(FIRST_REFRESH_MS)
  ctx.effect(() => () => {
    stop.abort()
    clearTimeout(timer)
  })
}

import net from 'node:net'
import { FrameDecoder, encodeFrame } from '@daemon/contract'
import type { Context } from '@deepseek-ai/cordis'
import type { AuthorizationPrompt } from '@deepseek-ai/dsh-authorization'
import type { CredentialKey, CredentialRef } from '@deepseek-ai/dsh-credentials'
import { type FlowInfo, SETUP_PIPE_ENV, type SetupAnswer, type SetupMessage, type SetupRequest, type SetupStatus } from './protocol.ts'

/**
 * Runs inside the short-lived dsh process that `daemon setup` starts. It connects back to the
 * CLI's pipe and performs what only dsh can do correctly: sign-ins through dsh's own flows
 * (`ctx.authorization`) and key writes through dsh's locked store (`ctx.credentials`). It never
 * reads a secret back out and never logs one.
 */

export const name = 'daemon-setup'
export const inject = ['authorization', 'credentials']

const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const RECORD_KEY = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/
const FLOWS_WAIT_MS = 30_000

export function apply(ctx: Context): void {
  const pipe = process.env[SETUP_PIPE_ENV]
  if (!pipe) return
  const socket = net.connect(pipe)
  ctx.effect(() => () => socket.destroy())
  socket.setEncoding('utf8')
  socket.on('error', () => {})

  const send = (message: SetupMessage) => socket.write(encodeFrame(message))
  const prompts = new Map<number, { resolve: (value: string) => void, reject: (error: Error) => void, attempt: AbortController }>()
  let nextPromptId = 1

  async function flows(): Promise<FlowInfo[]> {
    const deadline = Date.now() + FLOWS_WAIT_MS
    let list = ctx.authorization.list()
    while (list.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200))
      list = ctx.authorization.list()
    }
    return list.map(f => ({ key: String(f.key), label: f.label, methods: f.methods.map(m => ({ id: m.id, label: m.label })) }))
  }

  async function signIn(key: string, method: string | undefined): Promise<'authorized' | 'cancelled'> {
    if (!RECORD_KEY.test(key)) throw new Error(`not a credential record key: ${key}`)
    const attempt = new AbortController()
    const outcome = await ctx.authorization.begin({
      key: key as CredentialKey,
      ...(method ? { method } : {}),
      signal: attempt.signal,
      interaction: {
        notify: notice => send({ event: 'notice', message: notice.message, ...(notice.url ? { url: notice.url } : {}), ...(notice.code ? { code: notice.code } : {}) }),
        prompt: (prompt: AuthorizationPrompt) => new Promise<string>((resolve, reject) => {
          const promptId = nextPromptId++
          prompts.set(promptId, { resolve, reject, attempt })
          prompt.signal?.addEventListener('abort', () => {
            prompts.delete(promptId)
            reject(new Error('prompt withdrawn'))
          }, { once: true })
          send({
            event: 'prompt',
            promptId,
            kind: prompt.kind,
            message: prompt.message,
            ...(prompt.kind === 'select' ? { options: prompt.options.map(o => ({ value: o.id, label: o.label })) } : {}),
          })
        }),
      },
    })
    return outcome.status
  }

  async function status(refs: readonly string[], records: readonly string[]): Promise<SetupStatus> {
    const refState: Record<string, boolean> = {}
    for (const ref of refs.filter(r => REF_NAME.test(r))) refState[ref] = (await ctx.credentials.describe(ref as CredentialRef)).configured
    const recordState: Record<string, boolean> = {}
    for (const key of records.filter(k => RECORD_KEY.test(k))) recordState[key] = (await ctx.credentials.describeRecord(key as CredentialKey)).configured
    return { refs: refState, records: recordState }
  }

  async function handle(request: SetupRequest): Promise<unknown> {
    switch (request.op) {
      case 'flows':
        return flows()
      case 'sign-in':
        return signIn(request.key, request.method)
      case 'set-key':
        if (!REF_NAME.test(request.ref) || request.value.length === 0) throw new Error('a key needs a name and a value')
        await ctx.credentials.set(request.ref as CredentialRef, request.value)
        return { stored: request.ref }
      case 'status':
        return status(request.refs, request.records)
    }
  }

  const decoder = new FrameDecoder()
  socket.on('data', (chunk: string) => {
    for (const frame of decoder.push(chunk) as Array<SetupRequest | SetupAnswer>) {
      if ('promptId' in frame) {
        const pending = prompts.get(frame.promptId)
        prompts.delete(frame.promptId)
        if (!pending) continue
        if (frame.op === 'answer') pending.resolve(frame.value)
        else {
          // A declined prompt withdraws the whole attempt, which dsh reports as `cancelled`.
          pending.attempt.abort()
          pending.reject(new Error('declined'))
        }
        continue
      }
      handle(frame).then(
        result => send({ id: frame.id, ok: true, result }),
        (error: unknown) => send({ id: frame.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
      )
    }
  })
}

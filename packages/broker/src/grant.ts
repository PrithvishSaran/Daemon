import { authContextFrom, credentialStoreFrom } from '@deepseek-ai/dsh-llm-pi-ai/src/auth.ts'
import { createModels } from '@earendil-works/pi-ai'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import { accountIdOf } from './jwt.ts'

/**
 * The real Codex grant, read inside the dsh host through the host's own credential plane (the one
 * shared store). pi-ai refreshes an expiring token under the store's cross-process lock, the
 * same way the host's own requests do. Never logged, never handed to a hands-world child.
 */

export interface Grant {
  readonly token: string
  readonly accountId: string
}

export type GrantSource = () => Promise<Grant>

/** `ctx` is the broker plugin's Cordis context in the dsh host. */
export function codexGrant(ctx: unknown): GrantSource {
  const context = ctx as Parameters<typeof credentialStoreFrom>[0]
  const models = createModels({ credentials: credentialStoreFrom(context), authContext: authContextFrom(context) })
  models.setProvider(openaiCodexProvider())
  return async () => {
    const result = await models.getAuth('openai-codex')
    const token = result?.auth.apiKey
    if (!token) throw new Error('no Codex sign-in in the credential store; run the setup section')
    const accountId = accountIdOf(token)
    if (!accountId) throw new Error('the Codex token carries no account id')
    return { token, accountId }
  }
}

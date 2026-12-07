import { readYaml, setYamlKeys, upsertPatchRow } from '../config-files.ts'
import { PROFILE, SETUP_PROFILE, type SetupContext, gatewayYaml, profilePatch, separateStore, sharedStore } from '../context.ts'
import type { Prompter } from '../terminal.ts'

/** The credential store daemon uses now (from `gateway.yaml`), or `undefined` before setup chose one. */
export function currentStore(ctx: SetupContext): string | undefined {
  const value = readYaml(gatewayYaml(ctx.paths)).credentialsFile
  return typeof value === 'string' ? value : undefined
}

/**
 * Where daemon keeps its logins. Every consumer must agree: the setup profile (where sign-ins
 * write), the daemon profile (where the host reads), and the kernel (bot tokens, `gateway.yaml`).
 */
export async function chooseStore(ctx: SetupContext, ui: Prompter): Promise<string> {
  const separate = separateStore(ctx.paths)
  const shared = sharedStore()
  const store = await ui.choose('Where should daemon keep its logins?', [
    { value: separate, label: `Its own store (${separate}): sign in separately, no conflicts with Codex CLI or your own dsh (recommended)` },
    { value: shared, label: `Share your dsh store (${shared}): reuse the logins you already have` },
  ])
  applyStore(ctx, store)
  ui.say(`Logins: ${store}`)
  return store
}

export function applyStore(ctx: SetupContext, store: string): void {
  const row = { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local', config: { path: store.replaceAll('\\', '/') } }
  upsertPatchRow(profilePatch(ctx.paths, PROFILE), row)
  upsertPatchRow(profilePatch(ctx.paths, SETUP_PROFILE), row)
  setYamlKeys(gatewayYaml(ctx.paths), { credentialsFile: store.replaceAll('\\', '/') })
}

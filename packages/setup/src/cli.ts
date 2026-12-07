import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultHarnessDir, resolvePaths } from '@daemon/contract'
import { SETUP_PROFILE, type SetupContext } from './context.ts'
import { signInToModel } from './sections/models.ts'
import { chooseLearning } from './sections/learning.ts'
import { identifyOwner } from './sections/owner.ts'
import { connectPlatform } from './sections/platforms.ts'
import { starterServices } from './sections/starter.ts'
import { applyStore, chooseStore, currentStore } from './sections/store.ts'
import { SetupSession } from './session.ts'
import { Terminal } from './terminal.ts'

/**
 * `node packages/setup/src/cli.ts [--harness DIR]`: daemon's setup, Hermes-style. Sign in with
 * whatever you have (subscription OAuth or API keys, through dsh's own flows), connect chat
 * platforms, tell daemon who you are, and turn on starter services for an adopted site. Run it in your own terminal; it only changes daemon's
 * home and the credential store you choose.
 */

const { values } = parseArgs({ options: { harness: { type: 'string', default: defaultHarnessDir() } } })
const paths = resolvePaths()
const ui = new Terminal()

if (!existsSync(join(paths.dshHome, 'profiles', SETUP_PROFILE, 'package.json'))) {
  ui.say(`The ${SETUP_PROFILE} profile is missing. Run: node packages/bundle/src/install-cli.ts`)
  process.exit(1)
}

let session: SetupSession | undefined
const ctx: SetupContext = {
  paths,
  harnessDir: values.harness,
  nodePath: process.execPath,
  async session() {
    if (!session) {
      ui.say('Starting dsh for sign-in (this can take a minute)...')
      session = await SetupSession.open({
        command: process.execPath,
        args: ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', SETUP_PROFILE],
        cwd: values.harness,
        env: { DSH_HOME: paths.dshHome },
      }, ui)
    }
    return session
  },
}

ui.say('daemon setup')
const store = currentStore(ctx)
if (store) applyStore(ctx, store)
else await chooseStore(ctx, ui)

try {
  for (;;) {
    const choice = await ui.choose('\nWhat next?', [
      { value: 'model', label: 'Sign in to a model provider (ChatGPT/Codex, Claude, OpenRouter, API keys, ...)' },
      { value: 'platform', label: 'Connect a chat platform (Telegram, Discord, Slack, email, GitHub)' },
      { value: 'owner', label: 'Tell daemon who you are (owner accounts)' },
      { value: 'learning', label: 'How daemon learns at night (low, efficient, high, custom or off)' },
      { value: 'starter', label: 'Starter services (watches for an adopted site: suite, CI, deps, certificate, uptime, ...)' },
      { value: 'store', label: `Change where logins are kept (now: ${currentStore(ctx)})` },
      { value: 'done', label: 'Done' },
    ])
    if (choice === 'done') break
    try {
      if (choice === 'model') await signInToModel(ctx, ui)
      if (choice === 'platform') await connectPlatform(ctx, ui)
      if (choice === 'owner') await identifyOwner(ctx, ui)
      if (choice === 'learning') await chooseLearning(ctx, ui)
      if (choice === 'starter') await starterServices(ctx, ui)
      if (choice === 'store') {
        await chooseStore(ctx, ui)
        session?.close()
        session = undefined
      }
    } catch (error) {
      ui.say(`That did not work: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
} finally {
  session?.close()
  ui.close()
}

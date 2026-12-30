import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Joins the console's browser half (`client/*.js`, in the order below) into `lib/client.js`, the one
 * file dsh loads for this package, in dsh's bundle format: `window.__ModuleLoader__.load` with an
 * injected `require` (React and dsh's primitives come from the app). The files share one scope, so a
 * file uses what the files before it define. Run after editing a client file:
 *
 *   node packages/console/scripts/build-client.ts
 *
 * The test checks `lib/client.js` is this output, so a forgotten build fails the suite.
 */

export const CLIENT_FILES = ['base', 'settings', 'charts', 'chats', 'overview', 'inbox', 'runs', 'activity', 'learning', 'automations', 'media', 'computer', 'register'] as const

const root = new URL('../', import.meta.url)

const HEAD = `// GENERATED from client/*.js by scripts/build-client.ts: edit those files, then run
//   node packages/console/scripts/build-client.ts
// Browser half of @daemon/console in dsh's client bundle format (window.__ModuleLoader__.load + an
// injected require), so dsh loads it with no build of its own: Settings > Daemon, and the sidebar
// pages Overview, Inbox, Runs, Activity, Learning, Automations and Computer, and the + menu's My computer. Data comes from /api/daemon/* on
// this same origin, behind dsh's own browser session, and the app's chats from dsh's session list.
window.__ModuleLoader__.load({
  id: '@daemon/console',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
`

const TAIL = `
    return module.exports
  },
})
`

export function buildClient(): string {
  const parts = ['poll', ...CLIENT_FILES].map((name) => {
    const path = name === 'poll' ? '../core/poll.js' : `client/${name}.js`
    const text = readFileSync(new URL(path, root), 'utf8').replace(/\r\n/g, '\n').trimEnd()
    return `    // ---- client/${name}.js\n${text.split('\n').map(line => (line === '' ? '' : `    ${line}`)).join('\n')}`
  })
  return `${HEAD}\n${parts.join('\n\n')}\n${TAIL}`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = buildClient()
  writeFileSync(new URL('lib/client.js', root), out)
  console.log(`lib/client.js: ${CLIENT_FILES.length} files, ${out.split('\n').length} lines`)
}

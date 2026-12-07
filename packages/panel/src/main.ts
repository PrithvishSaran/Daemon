import { resolvePaths } from '@daemon/contract'
import { startPanel } from './server.ts'

/** `node packages/panel/src/main.ts [port]`: serves the panel on 127.0.0.1 and prints the link to open. */
const port = Number(process.argv[2] ?? process.env.DAEMON_PANEL_PORT ?? 3091)
const panel = await startPanel({ paths: resolvePaths(process.env), port })
console.log(`daemon panel: ${panel.openUrl}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void panel.close().then(() => process.exit(0)))

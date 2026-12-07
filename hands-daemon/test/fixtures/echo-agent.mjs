// A stand-in for a dsh ACP child: echoes each ndjson line with what it can see of its environment.
import { createInterface } from 'node:readline'

const seen = [
  'DSH_HOME', 'TEMP', 'DAEMON_TICKET_ID', 'DAEMON_BROKER_URL', 'NO_PROXY', 'SECRET_TOKEN', 'OPENAI_API_KEY', 'PATH',
  'COREPACK_HOME', 'COREPACK_ENABLE_DOWNLOAD_PROMPT', 'COREPACK_ENABLE_AUTO_PIN', 'npm_config_cache', 'PSExecutionPolicyPreference',
]
const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const env = Object.fromEntries(seen.map(name => [name, process.env[name] ?? null]))
  process.stdout.write(`${JSON.stringify({ echo: JSON.parse(line), env, cwd: process.cwd(), pid: process.pid })}\n`)
})

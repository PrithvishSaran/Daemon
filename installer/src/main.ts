import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { autostart } from './autostart.ts'
import { exportHarness } from './dev.ts'
import { doctor } from './doctor.ts'
import { install } from './install.ts'
import { layout } from './layout.ts'
import { pack } from './pack.ts'
import { UserError, childEnv, say } from './run.ts'
import { open, start, status, stop } from './service.ts'
import { requireNode } from './toolchain.ts'
import { update } from './update.ts'

const HELP = `daemon <command>

  install [--rebuild] [--port N]
                        set up or repair this install (safe to run again; keeps your data);
                        --port picks the app's port on a first install (default 3090)
  setup                 sign in to models, connect chat platforms, say who you are
  start [--no-wait]     start daemon in the background and print the app's link
  stop                  stop daemon
  restart               stop, then start
  status                what is running, and the app's link
  open                  open the app in your browser
  update                pull the newest daemon, rebuild, restart (keeps your data)
  autostart on|off      start daemon when you log in
  doctor                check the install and say how to fix each gap
  chrome on [--background] | off | status
                        let daemon's agents use Chrome on this computer (see the app's Computer page)
  dev export-harness [--pin <commit>]
                        write your harness commits to harness/patches (for daemon developers)
  dev pack --repository <owner>/<name> [--version V] [--out DIR]
                        build the release archive people install from (for daemon developers)

Your data lives in ~/.daemon (or DAEMON_HOME); model sign-ins in the credential store you chose in setup.`

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      rebuild: { type: 'boolean', default: false },
      'no-wait': { type: 'boolean', default: false },
      pin: { type: 'string' },
      repository: { type: 'string' },
      version: { type: 'string' },
      out: { type: 'string' },
      port: { type: 'string' },
      background: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  const [command, arg] = positionals
  if (values.help || !command || command === 'help') {
    say(HELP)
    return 0
  }
  requireNode()
  const l = layout()
  switch (command) {
    case 'install':
      install(l, { rebuild: values.rebuild, port: values.port })
      say('\ndaemon is installed. Next: `daemon setup` to sign in to a model, then `daemon start`.')
      return 0
    case 'setup':
      return spawnSync(process.execPath, [join(l.repo, 'packages', 'setup', 'src', 'cli.ts'), '--harness', l.harness], { stdio: 'inherit', env: childEnv(l.tools) }).status ?? 1
    case 'start':
      await start(l, { wait: !values['no-wait'] })
      return 0
    case 'stop':
      await stop()
      return 0
    case 'restart':
      await stop()
      await start(l)
      return 0
    case 'status':
      await status()
      return 0
    case 'open':
      await open()
      return 0
    case 'update':
      await update(l)
      return 0
    case 'autostart':
      if (arg !== 'on' && arg !== 'off') throw new UserError('Use `daemon autostart on` or `daemon autostart off`.')
      autostart(l, arg === 'on')
      return 0
    case 'chrome': {
      if (arg !== 'on' && arg !== 'off' && arg !== 'status') throw new UserError('Use `daemon chrome on [--background]`, `daemon chrome off` or `daemon chrome status`.')
      const args = [join(l.repo, 'site-link', 'src', 'cli.ts'), 'chrome', arg, ...(values.background ? ['--background'] : [])]
      return spawnSync(process.execPath, args, { stdio: 'inherit', env: childEnv(l.tools) }).status ?? 1
    }
    case 'doctor':
      return (await doctor(l)) ? 0 : 1
    case 'dev':
      if (arg === 'pack') {
        pack(l, { out: resolve(values.out ?? 'release'), ...values.version ? { version: values.version } : {}, ...values.repository ? { repository: values.repository } : {} })
        return 0
      }
      if (arg !== 'export-harness') throw new UserError('Use `daemon dev export-harness [--pin <commit>]` or `daemon dev pack --repository <owner>/<name>`.')
      exportHarness(l, values.pin)
      return 0
    default:
      throw new UserError(`Unknown command "${command}".\n\n${HELP}`)
  }
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  const parseError = (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
  if (!(error instanceof UserError) && !parseError) throw error
  console.error(`daemon: ${(error as Error).message}`)
  process.exitCode = 1
}

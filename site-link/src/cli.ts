import { resolvePaths } from '@daemon/contract'
import { runAudit } from './audit.ts'
import { chromeStatus, setChrome } from './chrome.ts'
import { join, leave, offer, rotate, status, withdraw } from './commands.ts'

/**
 * `node site-link/src/cli.ts <join|offer|withdraw|status|rotate|leave> ...`, typed on the site:
 *   join <https://link.name> --code ABCD-1234 [--name laptop]   (default: this computer's name)
 *   offer <folder> as <name> [--write]
 *   withdraw <name>
 *   chrome on [--background] | off | status   (daemon's agents may use Chrome on this machine)
 *   status | rotate | leave
 */

const [command, ...args] = process.argv.slice(2)
const paths = resolvePaths()
const option = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

try {
  let lines: string[]
  switch (command) {
    case 'join': {
      const code = option('--code')
      if (args[0] === undefined || code === undefined) throw new Error('usage: join <link address> --code ABCD-1234 [--name laptop]')
      const name = option('--name')
      lines = await join(paths, { brain: args[0], code, ...name === undefined ? {} : { name } }, () => runAudit())
      break
    }
    case 'offer': {
      const as = args.indexOf('as')
      if (as !== 1 || args[2] === undefined) throw new Error('usage: offer <folder> as <name> [--write]')
      lines = offer(paths, { folder: args[0]!, name: args[2], write: args.includes('--write') })
      break
    }
    case 'withdraw': {
      if (args[0] === undefined) throw new Error('usage: withdraw <name>')
      lines = withdraw(paths, args[0])
      break
    }
    case 'chrome': {
      if (args[0] === 'status') lines = chromeStatus(paths)
      else if (args[0] === 'on' || args[0] === 'off') lines = setChrome(paths, args[0] === 'on', args.includes('--background'))
      else throw new Error('usage: chrome on [--background] | off | status')
      break
    }
    case 'status': lines = status(paths); break
    case 'rotate': lines = rotate(paths); break
    case 'leave': lines = leave(paths); break
    default: throw new Error('usage: site-link/src/cli.ts join|offer|withdraw|chrome|status|rotate|leave')
  }
  for (const line of lines) console.log(line)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

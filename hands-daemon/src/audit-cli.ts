import { bootAudit } from './boot-audit.ts'
import { linuxAudit } from './linux-audit.ts'
import { takeLinuxSnapshot } from './linux-snapshot.ts'
import { takeSnapshot } from './snapshot.ts'

/**
 * `node hands-daemon/src/audit-cli.ts [--json]`: runs the boot audit once, read-only; exit 1 when
 * workers must stay off. `--json` is the kernel's `boot-audit` self-watch: it also says whether the
 * worker principal is installed at all. Windows and Linux have an audit;
 * elsewhere none is designed.
 */
const json = process.argv.includes('--json')

function audit(): { installed: boolean, ok: boolean, failures: string[] } | null {
  if (process.platform === 'win32') {
    const snapshot = takeSnapshot()
    return { installed: snapshot.account.exists, ...bootAudit(snapshot) }
  }
  if (process.platform === 'linux') {
    const snapshot = takeLinuxSnapshot()
    return { installed: snapshot.account.exists, ...linuxAudit(snapshot) }
  }
  return null
}

const result = audit()
if (result === null) {
  if (json) console.log(JSON.stringify({ designed: false }))
  else console.log('boot audit: not designed on this platform')
} else {
  if (json) {
    console.log(JSON.stringify({ designed: true, installed: result.installed, ok: result.ok, failures: result.failures }))
  } else if (result.ok) {
    console.log('boot audit: pass — workers may start')
  } else {
    console.log('boot audit: FAIL — workers stay off')
    for (const failure of result.failures) console.log(`- ${failure}`)
  }
  if (!result.ok) process.exitCode = 1
}

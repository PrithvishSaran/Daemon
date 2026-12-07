import { resolvePaths } from '@daemon/contract'
import { startService } from './service.ts'

/** The browser service process. The dsh host starts it and holds its stdin; when the host goes, so does this. */

const service = await startService(resolvePaths())
console.log(`daemon browser service on 127.0.0.1:${service.port}`)

let stopping = false
const stop = () => {
  if (stopping) return
  stopping = true
  void service.stop().finally(() => process.exit(0))
}

process.stdin.on('end', stop).on('close', stop).resume()
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

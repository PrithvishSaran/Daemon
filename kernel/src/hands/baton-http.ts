import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type Baton, BatonRefused } from './baton.ts'
import type { Checks } from '../tickets/checks.ts'
import type { Bearers } from './bearers.ts'
import type { Runs } from './runs.ts'

/**
 * The baton RPC on loopback (loopback HTTP with per-Ticket bearers for hands). Each
 * call is `POST /baton/<read|progress|handoff|contract|task|evidence|verdict|compacted|flush|run>` with the leg's bearer; the bearer alone decides
 * which Ticket is touched, so a worker can never name another Ticket.
 */

const MAX_BODY_BYTES = 64 * 1024

/** `port` 0 is any free port; a Linux brain passes the fixed one its egress rule allows. */
export async function startBatonServer(baton: Baton, bearers: Bearers, checks: Checks, runs: Runs, port = 0): Promise<{ server: Server, url: string }> {
  // A `run` waits for the host's code run (up to MAX_RUN_SECONDS plus grace), longer than Node's request timeout.
  const server = createServer({ requestTimeout: 0 }, (req, res) => void handle(req, res, baton, bearers, checks, runs))
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/baton` }
}

async function handle(req: IncomingMessage, res: ServerResponse, baton: Baton, bearers: Bearers, checks: Checks, runs: Runs): Promise<void> {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const call = /^\/baton\/(read|progress|handoff|contract|task|evidence|verdict|compacted|flush|run)$/.exec(req.url ?? '')?.[1]
  if (req.method !== 'POST' || !call) return send(404, { error: 'unknown baton call' })
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
  const owner = bearer === undefined ? null : bearers.resolve(bearer)
  if (!owner) return send(401, { error: 'unknown, revoked or ended bearer' })
  // A checker's bearer reaches only its verdict; a worker's never does.
  if ((owner.role === 'checker') !== (call === 'verdict')) return send(403, { error: `a ${owner.role} cannot call baton ${call}` })

  let body: unknown = {}
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY_BYTES) return send(413, { error: `body over ${MAX_BODY_BYTES} bytes` })
      chunks.push(chunk as Buffer)
    }
    if (size > 0) body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return send(400, { error: 'body is not JSON' })
  }

  try {
    if (call === 'verdict') {
      const stored = checks.storeVerdict(owner.ticketId, body)
      return 'error' in stored ? send(400, stored) : send(200, stored)
    }
    if (call === 'run') {
      const answer = await runs.request(owner.ticketId, owner.leg, body)
      return 'error' in answer ? send(answer.status, { error: answer.error }) : send(200, answer)
    }
    if (call === 'read') return send(200, baton.read(owner.ticketId))
    if (call === 'progress') return send(200, baton.progress(owner.ticketId, owner.leg, body))
    if (call === 'handoff') return send(200, baton.handoff(owner.ticketId, owner.leg, body))
    if (call === 'compacted') return send(200, baton.compacted(owner.ticketId, owner.leg))
    if (call === 'flush') return send(200, baton.flush(owner.ticketId, owner.leg, body))
    return send(200, baton.propose(owner.ticketId, owner.leg, call as 'contract' | 'task' | 'evidence', body))
  } catch (error) {
    if (error instanceof BatonRefused) return send(error.code === 'invalid' ? 400 : 409, { error: error.message })
    return send(500, { error: 'baton call failed' })
  }
}

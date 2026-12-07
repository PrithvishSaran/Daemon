import { type Socket, connect as tcp } from 'node:net'
import { connect as tls } from 'node:tls'

/**
 * A minimal IMAP4rev1 client for one mailbox: LOGIN, SELECT, UID SEARCH, UID FETCH of whole
 * messages, UID STORE of `\Seen`, and IDLE. Responses are parsed line by line with `{n}` literals.
 * Passwords never appear in errors.
 */

export class ImapError extends Error {
  readonly isAuthFailure: boolean

  constructor(message: string, isAuthFailure = false) {
    super(message)
    this.isAuthFailure = isAuthFailure
  }
}

export interface ImapResponse {
  /** The response line with each literal replaced by `{literal N}`. */
  readonly line: string
  readonly literals: Buffer[]
}

export interface ImapOptions {
  readonly host: string
  readonly port: number
  readonly secure: boolean
}

export class ImapClient {
  private readonly socket: Socket
  private buffer: Buffer = Buffer.alloc(0)
  private tag = 0
  private waiting: { tag: string, untagged: ImapResponse[], resolve: (r: { status: string, text: string, untagged: ImapResponse[] }) => void, reject: (e: Error) => void } | null = null
  private onUntagged: ((r: ImapResponse) => void) | null = null
  private closed: Error | null = null
  private greeting: Promise<void>

  private constructor(socket: Socket) {
    this.socket = socket
    let greeted: () => void
    this.greeting = new Promise((resolve) => { greeted = resolve })
    this.onUntagged = () => greeted()
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    const fail = (error: Error) => {
      this.closed = error
      this.waiting?.reject(error)
      this.waiting = null
    }
    socket.on('error', () => fail(new ImapError('connection error')))
    socket.on('close', () => fail(new ImapError('connection closed')))
  }

  static async connect(options: ImapOptions): Promise<ImapClient> {
    const socket = options.secure ? tls({ host: options.host, port: options.port, servername: options.host }) : tcp({ host: options.host, port: options.port })
    await new Promise<void>((resolve, reject) => {
      socket.once(options.secure ? 'secureConnect' : 'connect', () => resolve())
      socket.once('error', () => reject(new ImapError(`cannot reach ${options.host}:${options.port}`)))
    })
    const client = new ImapClient(socket)
    await client.greeting
    client.onUntagged = null
    return client
  }

  async login(user: string, password: string): Promise<void> {
    const r = await this.command(`LOGIN ${quote(user)} ${quote(password)}`)
    if (r.status !== 'OK') throw new ImapError(`login refused: ${r.text.replace(password, '***')}`, true)
  }

  async select(mailbox: string): Promise<{ uidValidity: string }> {
    const r = await this.command(`SELECT ${quote(mailbox)}`)
    if (r.status !== 'OK') throw new ImapError(`cannot select ${mailbox}: ${r.text}`)
    const line = r.untagged.find(u => /UIDVALIDITY \d+/.test(u.line))?.line ?? ''
    return { uidValidity: /UIDVALIDITY (\d+)/.exec(line)?.[1] ?? '0' }
  }

  /** UIDs greater than `after`, ascending. */
  async uidsAfter(after: number): Promise<number[]> {
    const r = await this.command(`UID SEARCH UID ${after + 1}:*`)
    const uids = r.untagged.filter(u => u.line.startsWith('* SEARCH')).flatMap(u => u.line.slice(8).trim().split(/\s+/)).filter(Boolean).map(Number)
    return [...new Set(uids)].filter(u => u > after).sort((a, b) => a - b)
  }

  /** The whole message, without setting `\Seen`. */
  async fetch(uid: number): Promise<string | null> {
    const r = await this.command(`UID FETCH ${uid} (BODY.PEEK[])`)
    const hit = r.untagged.find(u => u.literals.length > 0)
    return hit ? hit.literals[0]!.toString('utf8') : null
  }

  async markSeen(uid: number): Promise<void> {
    await this.command(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`)
  }

  /** Waits in IDLE until the server reports a change or `ms` passes. */
  async idle(ms: number, signal: AbortSignal): Promise<void> {
    const tag = this.nextTag()
    let wake: () => void = () => {}
    const woken = new Promise<void>((resolve) => { wake = resolve })
    this.onUntagged = r => (/^\* \d+ (EXISTS|RECENT)/.test(r.line) || r.line.startsWith('+')) && !r.line.startsWith('+ idling') ? wake() : undefined
    // A closed connection ends the wait at once (and its rejection is handled here, not later).
    const done = this.expect(tag).then(() => {}, () => wake())
    this.socket.write(`${tag} IDLE\r\n`)
    const timer = setTimeout(wake, ms)
    const abort = () => wake()
    signal.addEventListener('abort', abort, { once: true })
    await woken
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    this.onUntagged = null
    if (!this.closed) this.socket.write('DONE\r\n')
    await done
  }

  close(): void {
    this.socket.destroy()
  }

  private command(text: string): Promise<{ status: string, text: string, untagged: ImapResponse[] }> {
    const tag = this.nextTag()
    const done = this.expect(tag)
    this.socket.write(`${tag} ${text}\r\n`)
    return done
  }

  private expect(tag: string): Promise<{ status: string, text: string, untagged: ImapResponse[] }> {
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => {
      this.waiting = { tag, untagged: [], resolve, reject }
    })
  }

  private nextTag(): string {
    return `d${++this.tag}`
  }

  /** Takes every complete response (a line, its literals and the line's rest) off the buffer. */
  private drain(): void {
    for (;;) {
      const parsed = takeResponse(this.buffer)
      if (!parsed) return
      this.buffer = parsed.rest
      const response = parsed.response
      const waiting = this.waiting
      if (waiting && response.line.startsWith(`${waiting.tag} `)) {
        const [, status = 'BAD', ...rest] = response.line.split(' ')
        this.waiting = null
        waiting.resolve({ status, text: rest.join(' '), untagged: waiting.untagged })
      } else {
        this.onUntagged?.(response)
        waiting?.untagged.push(response)
      }
    }
  }
}

function takeResponse(buffer: Buffer): { response: ImapResponse, rest: Buffer } | null {
  let line = ''
  const literals: Buffer[] = []
  let at = 0
  for (;;) {
    const crlf = buffer.indexOf('\r\n', at)
    if (crlf === -1) return null
    const piece = buffer.subarray(at, crlf).toString('utf8')
    const size = /\{(\d+)\}$/.exec(piece)
    if (!size) return { response: { line: line + piece, literals }, rest: buffer.subarray(crlf + 2) }
    const start = crlf + 2
    const end = start + Number(size[1])
    if (buffer.length < end) return null
    literals.push(buffer.subarray(start, end))
    line += `${piece.slice(0, size.index)}{literal ${literals.length - 1}}`
    at = end
  }
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

import { type Socket, connect as tcp } from 'node:net'
import { connect as tls } from 'node:tls'

/**
 * A minimal SMTP submission client: implicit TLS (port 465) or plain (tests), EHLO, AUTH PLAIN,
 * one message per connection with dot-stuffing. Passwords never appear in errors.
 */

export class SmtpError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(`smtp ${code}: ${message}`)
    this.code = code
  }

  get isAuthFailure(): boolean {
    return this.code === 535 || this.code === 530
  }
}

export interface SmtpOptions {
  readonly host: string
  readonly port: number
  readonly secure: boolean
  readonly user: string
  readonly password: () => string
}

export async function sendMail(options: SmtpOptions, envelope: { from: string, to: readonly string[] }, raw: string, signal?: AbortSignal): Promise<void> {
  const socket: Socket = options.secure ? tls({ host: options.host, port: options.port, servername: options.host }) : tcp({ host: options.host, port: options.port })
  const replies: string[] = []
  let pending = ''
  let notify: (() => void) | null = null
  socket.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8')
    let i: number
    while ((i = pending.indexOf('\r\n')) !== -1) {
      const line = pending.slice(0, i)
      pending = pending.slice(i + 2)
      replies.push(line)
      if (/^\d{3} /.test(line)) notify?.()
    }
  })
  const abort = () => socket.destroy()
  signal?.addEventListener('abort', abort, { once: true })
  /** The next complete reply (its last line has a space after the code). */
  const reply = (): Promise<{ code: number, text: string }> => new Promise((resolve, reject) => {
    const check = () => {
      const last = replies.findIndex(l => /^\d{3} /.test(l))
      if (last === -1) return false
      const lines = replies.splice(0, last + 1)
      notify = null
      resolve({ code: Number(lines.at(-1)!.slice(0, 3)), text: lines.map(l => l.slice(4)).join(' ') })
      return true
    }
    if (!check()) notify = () => void check()
    socket.once('close', () => reject(new SmtpError(0, 'connection closed')))
  })
  const step = async (line: string | null, expect: number) => {
    if (line !== null) socket.write(`${line}\r\n`)
    const r = await reply()
    if (Math.floor(r.code / 100) !== Math.floor(expect / 100)) throw new SmtpError(r.code, line?.startsWith('AUTH') ? 'authentication refused' : r.text)
    return r
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once(options.secure ? 'secureConnect' : 'connect', () => resolve())
      socket.once('error', () => reject(new SmtpError(0, `cannot reach ${options.host}:${options.port}`)))
      // An abort destroys the socket with no error event.
      socket.once('close', () => reject(new SmtpError(0, `cannot reach ${options.host}:${options.port}`)))
    })
    await step(null, 220)
    await step('EHLO daemon.local', 250)
    await step(`AUTH PLAIN ${Buffer.from(`\0${options.user}\0${options.password()}`).toString('base64')}`, 235)
    await step(`MAIL FROM:<${envelope.from}>`, 250)
    for (const to of envelope.to) await step(`RCPT TO:<${to}>`, 250)
    await step('DATA', 354)
    const body = raw.replace(/\r?\n/g, '\r\n').split('\r\n').map(l => (l.startsWith('.') ? `.${l}` : l)).join('\r\n')
    await step(`${body}\r\n.`, 250)
    socket.write('QUIT\r\n')
  } finally {
    signal?.removeEventListener('abort', abort)
    socket.end()
  }
}

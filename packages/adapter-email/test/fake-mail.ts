import { type Server, type Socket, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'

export const DAEMON_ADDRESS = 'daemon@example.com'
export const USER = 'daemon@example.com'
export const PASSWORD = 'imap-test-password'

/**
 * A loopback IMAP server (one INBOX: LOGIN, SELECT, UID SEARCH/FETCH/STORE, IDLE) and SMTP server
 * (EHLO, AUTH PLAIN, one message per connection). Tests add mail with `deliver` and read `sent`.
 */
export class FakeMail {
  readonly messages: Array<{ uid: number, raw: string, seen: boolean }> = []
  readonly sent: Array<{ from: string, to: string[], raw: string }> = []
  /** The next N SMTP submissions are refused with 451. */
  failSends = 0
  password = PASSWORD
  logins = 0
  private imap: Server | null = null
  private smtp: Server | null = null
  private idlers = new Set<Socket>()
  private nextUid = 1
  private sockets = new Set<Socket>()

  async listen(): Promise<{ imapPort: number, smtpPort: number }> {
    this.imap = createServer(s => this.imapSession(s))
    this.smtp = createServer(s => this.smtpSession(s))
    await Promise.all([this.imap, this.smtp].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
    return { imapPort: (this.imap.address() as AddressInfo).port, smtpPort: (this.smtp.address() as AddressInfo).port }
  }

  /** New mail in the INBOX; wakes anyone in IDLE. */
  deliver(raw: string): void {
    this.messages.push({ uid: this.nextUid++, raw, seen: false })
    for (const s of this.idlers) s.write(`* ${this.messages.length} EXISTS\r\n`)
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    await Promise.all([this.imap, this.smtp].map(server => new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))))
  }

  private track(socket: Socket): void {
    this.sockets.add(socket)
    socket.on('close', () => {
      this.sockets.delete(socket)
      this.idlers.delete(socket)
    })
    socket.on('error', () => {})
  }

  private imapSession(socket: Socket): void {
    this.track(socket)
    socket.write('* OK fake IMAP ready\r\n')
    let pending = ''
    let idleTag: string | null = null
    socket.on('data', (chunk) => {
      pending += String(chunk)
      let i: number
      while ((i = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, i)
        pending = pending.slice(i + 2)
        if (idleTag !== null && line === 'DONE') {
          this.idlers.delete(socket)
          socket.write(`${idleTag} OK IDLE terminated\r\n`)
          idleTag = null
          continue
        }
        const [tag, ...words] = line.split(' ')
        const command = words.join(' ')
        if (/^LOGIN /i.test(command)) {
          this.logins++
          socket.write(command.includes(`"${this.password}"`) ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n`)
        } else if (/^SELECT /i.test(command)) {
          socket.write(`* ${this.messages.length} EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n${tag} OK [READ-WRITE] selected\r\n`)
        } else if (/^UID SEARCH UID (\d+):\*/i.test(command)) {
          const from = Number(/UID (\d+):\*/i.exec(command)![1])
          const uids = this.messages.filter(m => m.uid >= from).map(m => m.uid)
          socket.write(`* SEARCH${uids.map(u => ` ${u}`).join('')}\r\n${tag} OK search done\r\n`)
        } else if (/^UID FETCH (\d+) /i.test(command)) {
          const uid = Number(/^UID FETCH (\d+)/i.exec(command)![1])
          const index = this.messages.findIndex(m => m.uid === uid)
          const m = this.messages[index]
          if (m) {
            const bytes = Buffer.from(m.raw, 'utf8')
            socket.write(Buffer.concat([Buffer.from(`* ${index + 1} FETCH (UID ${uid} BODY[] {${bytes.length}}\r\n`), bytes, Buffer.from(`)\r\n${tag} OK fetched\r\n`)]))
          } else socket.write(`${tag} OK nothing\r\n`)
        } else if (/^UID STORE (\d+) /i.test(command)) {
          const uid = Number(/^UID STORE (\d+)/i.exec(command)![1])
          const m = this.messages.find(x => x.uid === uid)
          if (m) m.seen = true
          socket.write(`${tag} OK stored\r\n`)
        } else if (/^IDLE$/i.test(command)) {
          idleTag = tag!
          this.idlers.add(socket)
          socket.write('+ idling\r\n')
        } else {
          socket.write(`${tag} BAD unknown\r\n`)
        }
      }
    })
  }

  private smtpSession(socket: Socket): void {
    this.track(socket)
    socket.write('220 fake SMTP ready\r\n')
    let pending = ''
    let data: string[] | null = null
    let from = ''
    let to: string[] = []
    socket.on('data', (chunk) => {
      pending += String(chunk)
      let i: number
      while ((i = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, i)
        pending = pending.slice(i + 2)
        if (data !== null) {
          if (line === '.') {
            this.sent.push({ from, to, raw: data.map(l => (l.startsWith('..') ? l.slice(1) : l)).join('\r\n') })
            data = null
            socket.write('250 queued\r\n')
          } else data.push(line)
          continue
        }
        if (/^EHLO /i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN\r\n')
        else if (/^AUTH PLAIN /i.test(line)) {
          const [, , password] = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0')
          socket.write(password === this.password ? '235 ok\r\n' : '535 authentication failed\r\n')
        } else if (/^MAIL FROM:/i.test(line)) {
          if (this.failSends > 0) {
            this.failSends--
            socket.write('451 try again later\r\n')
          } else {
            from = /<([^>]*)>/.exec(line)?.[1] ?? ''
            to = []
            socket.write('250 ok\r\n')
          }
        } else if (/^RCPT TO:/i.test(line)) {
          to.push(/<([^>]*)>/.exec(line)?.[1] ?? '')
          socket.write('250 ok\r\n')
        } else if (/^DATA$/i.test(line)) {
          data = []
          socket.write('354 go ahead\r\n')
        } else if (/^QUIT$/i.test(line)) socket.end('221 bye\r\n')
        else socket.write('500 unknown\r\n')
      }
    })
  }
}

let counter = 0

/** A raw RFC 5322 message, authenticated (`dkim=pass`) unless `auth` says otherwise. */
export function mail(m: { from: string, text: string, subject?: string, to?: string, messageId?: string, inReplyTo?: string, references?: string[], auth?: 'pass' | 'fail', quoted?: string }): string {
  const id = m.messageId ?? `<m${++counter}.${Date.now()}@example.org>`
  return [
    `Authentication-Results: mx.example.com; dkim=${m.auth ?? 'pass'} header.d=example.org; spf=${m.auth === 'fail' ? 'fail' : 'pass'}`,
    `From: Person <${m.from}>`, `To: ${m.to ?? DAEMON_ADDRESS}`, `Subject: ${m.subject ?? 'Hello'}`, `Message-ID: ${id}`,
    ...m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : [], ...m.references ? [`References: ${m.references.join(' ')}`] : [],
    'Content-Type: text/plain; charset=utf-8', '',
    m.text, ...m.quoted ? ['', `On Mon, 9 Nov 2026 someone wrote:`, ...m.quoted.split('\n').map(l => `> ${l}`)] : [], '',
  ].join('\r\n')
}

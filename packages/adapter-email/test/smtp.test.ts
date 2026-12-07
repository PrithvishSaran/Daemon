import net from 'node:net'
import { describe, expect, it, onTestFinished } from 'vitest'
import { sendMail } from '../src/smtp.ts'

/** A server that takes the connection and never says a word, as a stuck mail server does. */
async function silentServer(): Promise<number> {
  const sockets: net.Socket[] = []
  const server = net.createServer(socket => void sockets.push(socket))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })
  return (server.address() as net.AddressInfo).port
}

describe('SMTP send', () => {
  for (const secure of [false, true]) {
    it(`an abort ends a send stuck ${secure ? 'in the TLS handshake' : 'before the greeting'}`, async () => {
      const port = await silentServer()
      const outcome = sendMail(
        { host: '127.0.0.1', port, secure, password: () => 'x' } as Parameters<typeof sendMail>[0],
        { from: 'a@x', to: ['b@x'] }, 'Subject: hi\r\n\r\nhello', AbortSignal.timeout(100),
      ).then(() => 'sent', () => 'failed')
      expect(await Promise.race([outcome, new Promise(resolve => setTimeout(resolve, 2000, 'stuck'))])).toBe('failed')
    })
  }
})

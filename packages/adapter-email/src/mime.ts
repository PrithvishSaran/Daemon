import { randomBytes } from 'node:crypto'

/**
 * Just enough RFC 5322 / MIME for daemon's email adapter: read headers, the text/plain part (plain,
 * quoted-printable or base64), the threading headers and `Authentication-Results`; split a reply
 * into the sender's own words and what it quotes; compose a reply with attachments.
 */

export interface ParsedMail {
  readonly messageId: string
  readonly from: string
  readonly to: readonly string[]
  readonly subject: string
  readonly inReplyTo: string | null
  readonly references: readonly string[]
  /** DKIM or SPF passed, by the receiving server's `Authentication-Results`. */
  readonly authenticated: boolean
  readonly own: string
  readonly quoted: string
}

export function parseMail(raw: string): ParsedMail {
  const { headers, body } = split(raw)
  const header = (name: string) => headers.filter(h => h.name === name).map(h => h.value)
  const contentType = header('content-type')[0] ?? 'text/plain'
  const text = textPart(contentType, header('content-transfer-encoding')[0] ?? '7bit', body)
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const cut = lines.findIndex(l => /^>/.test(l) || /^On .+ wrote:\s*$/.test(l) || /^-----Original Message-----/.test(l))
  const own = (cut === -1 ? lines : lines.slice(0, cut)).join('\n').trim()
  const quoted = (cut === -1 ? [] : lines.slice(cut)).filter(l => !/^On .+ wrote:\s*$/.test(l)).map(l => l.replace(/^>\s?/, '')).join('\n').trim()
  const ids = (value: string | undefined) => (value ?? '').match(/<[^<>\s]+>/g) ?? []
  const auth = header('authentication-results').join(' ')
  return {
    messageId: ids(header('message-id')[0])[0] ?? `<missing-${randomBytes(6).toString('hex')}@daemon>`,
    from: addresses(header('from')[0] ?? '')[0] ?? '',
    to: [...header('to'), ...header('cc')].flatMap(addresses),
    subject: (header('subject')[0] ?? '').trim(),
    inReplyTo: ids(header('in-reply-to')[0])[0] ?? null,
    references: ids(header('references')[0]),
    authenticated: /\b(?:dkim|spf)=pass\b/i.test(auth),
    own,
    quoted,
  }
}

/** Lower-cased addresses in a header value. */
export function addresses(value: string): string[] {
  return (value.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []).map(a => a.toLowerCase())
}

function split(raw: string): { headers: Array<{ name: string, value: string }>, body: string } {
  const normal = raw.replace(/\r\n/g, '\n')
  const end = normal.indexOf('\n\n')
  const head = end === -1 ? normal : normal.slice(0, end)
  const headers: Array<{ name: string, value: string }> = []
  for (const line of head.split('\n')) {
    if (/^[ \t]/.test(line) && headers.length > 0) headers.at(-1)!.value += ` ${line.trim()}`
    else {
      const colon = line.indexOf(':')
      if (colon > 0) headers.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() })
    }
  }
  return { headers, body: end === -1 ? '' : normal.slice(end + 2) }
}

function textPart(contentType: string, encoding: string, body: string): string {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1]
  if (/^multipart\//i.test(contentType) && boundary) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break
      const { headers, body: partBody } = split(part.replace(/^\n/, ''))
      const type = headers.find(h => h.name === 'content-type')?.value ?? 'text/plain'
      if (/^(text\/plain|multipart\/)/i.test(type)) {
        const found = textPart(type, headers.find(h => h.name === 'content-transfer-encoding')?.value ?? '7bit', partBody)
        if (found) return found
      }
    }
    return ''
  }
  if (!/^text\/plain/i.test(contentType)) return ''
  if (/base64/i.test(encoding)) return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
  if (/quoted-printable/i.test(encoding)) {
    return Buffer.from(body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16))), 'latin1').toString('utf8')
  }
  return body
}

export interface Outgoing {
  readonly from: string
  readonly to: string
  readonly subject: string
  readonly inReplyTo: string | null
  readonly references: readonly string[]
  readonly text: string
  readonly attachments: ReadonlyArray<{ name: string, bytes: Uint8Array }>
  readonly domain: string
}

/** A reply as RFC 5322 text (CRLF), UTF-8 base64 text and base64 attachments; returns it with its Message-ID. */
export function composeMail(m: Outgoing, now: Date = new Date()): { messageId: string, raw: string } {
  const messageId = `<${randomBytes(12).toString('hex')}@${m.domain}>`
  const b64 = (bytes: Uint8Array) => (Buffer.from(bytes).toString('base64').match(/.{1,76}/g) ?? []).join('\r\n')
  const head = [
    `From: ${m.from}`, `To: ${m.to}`, `Subject: =?UTF-8?B?${Buffer.from(m.subject).toString('base64')}?=`, `Date: ${now.toUTCString()}`, `Message-ID: ${messageId}`,
    ...m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : [], ...m.references.length > 0 ? [`References: ${m.references.join(' ')}`] : [], 'MIME-Version: 1.0',
  ]
  const text = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(Buffer.from(m.text))]
  if (m.attachments.length === 0) return { messageId, raw: [...head, ...text, ''].join('\r\n') }
  const boundary = `daemon-${randomBytes(8).toString('hex')}`
  const parts = [
    [`--${boundary}`, ...text],
    ...m.attachments.map(a => [`--${boundary}`, `Content-Type: application/octet-stream; name="${a.name}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${a.name}"`, '', b64(a.bytes)]),
  ]
  return { messageId, raw: [...head, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts.flat(), `--${boundary}--`, ''].join('\r\n') }
}

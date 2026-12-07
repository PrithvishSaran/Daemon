import { type KernelClient, SendQueue } from '@daemon/core'

/**
 * Feeds the owner's chat in daemon's own app into memory: the same capture the kernel does for
 * chat platforms, for sessions that never pass the gateway. Only two things are sent: messages the
 * owner typed (dsh `source.kind: 'user'`) and daemon's plain-text replies in a session where they
 * typed. Tool calls, tool results, subagent sessions and daemon's own lanes are never sent, so the
 * rule of Level 0 holds: memory is the owner's words and what was said back to them. dsh gives a
 * subagent's prompt the same `user` source as a typed message, so the session's origin decides.
 * What is said while the kernel is down waits and is sent once it is back.
 */

/** daemon's own lanes: the Desk is captured by the kernel from the gateway, the rest are not conversation. */
const INTERNAL = ['desk-', 'memory-', 'router-', 'learn-']
const MAX_CHARS = 8000
/** Sessions remembered as "the owner typed here", oldest dropped first. */
const MAX_SESSIONS = 500

type Parts = ReadonlyArray<{ readonly type?: string, readonly text?: string }>

interface SessionEvent {
  readonly type: string
  readonly seq: number
  readonly data: unknown
}

export function appCaptureListener(
  kernel: Pick<KernelClient, 'call'>,
  onCaptured: (sessionId: string, personId: string) => void = () => {},
): (session: { readonly id: string, readonly header: { readonly origin?: string } }, event: SessionEvent) => void {
  const typedIn = new Set<string>()
  const queue = new SendQueue<{ sessionId: string, seq: number, role: 'person' | 'agent', text: string }>(async (message) => {
    const r = await kernel.call('memory.captureApp', message)
    if (r.captured && r.personId !== null) onCaptured(message.sessionId, r.personId)
  })
  const send = (sessionId: string, seq: number, role: 'person' | 'agent', text: string): void => {
    queue.push({ sessionId, seq, role, text: text.slice(0, MAX_CHARS) })
  }
  return (session, event) => {
    if (session.header.origin === 'subagent' || INTERNAL.some(prefix => session.id.startsWith(prefix))) return
    if (event.type === 'user/message') {
      const data = event.data as { content?: Parts, source?: { kind?: string } }
      if (data.source?.kind !== 'user') return
      const text = plainText(data.content)
      if (text === null) return
      typedIn.delete(session.id)
      typedIn.add(session.id)
      if (typedIn.size > MAX_SESSIONS) typedIn.delete(typedIn.values().next().value!)
      send(session.id, event.seq, 'person', text)
    } else if (event.type === 'assistant/message' && typedIn.has(session.id)) {
      const text = plainText((event.data as { message?: { content?: Parts } }).message?.content)
      if (text !== null) send(session.id, event.seq, 'agent', text)
    }
  }
}

/**
 * A message's text parts; null when it has none, or calls a tool (a step, not a reply). Reasoning,
 * images and files beside the text are left out.
 */
function plainText(content: Parts | undefined): string | null {
  if (!content || content.some(part => part.type === 'tool-call')) return null
  const text = content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n').trim()
  return text === '' ? null : text
}

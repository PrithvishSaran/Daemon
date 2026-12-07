// Stands in for the dsh-side plugin in session tests: same pipe, same protocol, canned answers.
import net from 'node:net'
import { FrameDecoder, encodeFrame } from '@daemon/contract'

const socket = net.connect(process.env.DAEMON_SETUP_PIPE!)
socket.setEncoding('utf8')
const decoder = new FrameDecoder()
const send = (m: unknown) => socket.write(encodeFrame(m))
const waiting = new Map<number, (frame: { op: string, value?: string }) => void>()

socket.on('data', (chunk: string) => {
  for (const frame of decoder.push(chunk) as Array<Record<string, unknown>>) {
    if (typeof frame.promptId === 'number') {
      waiting.get(frame.promptId)?.(frame as { op: string, value?: string })
      continue
    }
    const id = frame.id as number
    if (frame.op === 'flows') send({ id, ok: true, result: [{ key: 'llm-pi-ai/openai-codex', label: 'OpenAI Codex', methods: [{ id: 'oauth', label: 'Sign in' }] }] })
    if (frame.op === 'set-key') send({ id, ok: true, result: { stored: frame.ref } })
    if (frame.op === 'status') send({ id, ok: false, error: 'status is not available here' })
    if (frame.op === 'sign-in') {
      send({ event: 'notice', message: 'Open the page and enter the code', url: 'https://auth.example/device', code: 'WXYZ-1234' })
      send({ event: 'prompt', promptId: 1, kind: 'secret', message: 'Paste the key' })
      waiting.set(1, answer => send({ id, ok: true, result: answer.op === 'answer' && answer.value === 'good' ? 'authorized' : 'cancelled' }))
    }
  }
})
setInterval(() => {}, 1000)

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { FrameDecoder, encodeFrame } from '@daemon/contract'
import { SETUP_PIPE_ENV, type SetupMessage, type SetupRequest } from './protocol.ts'

type RequestBody = SetupRequest extends infer R ? R extends { id: number } ? Omit<R, 'id'> : never : never

export interface SetupUi {
  notice(message: string, url?: string, code?: string): void
  /** Returns the answer, or `null` to decline. */
  prompt(kind: 'text' | 'secret' | 'select', message: string, options?: ReadonlyArray<{ value: string, label: string }>): Promise<string | null>
}

export interface SetupProcess {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

/**
 * The CLI's end of a setup session: a private pipe and the dsh process whose plugin connects to
 * it. `process` is injectable so tests can run a stand-in plugin instead of dsh.
 */
export class SetupSession {
  private readonly socket: net.Socket
  private readonly server: net.Server
  private readonly child: ChildProcess
  private readonly pending = new Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void }>()
  private nextId = 1

  private constructor(server: net.Server, socket: net.Socket, child: ChildProcess, ui: SetupUi) {
    this.server = server
    this.socket = socket
    this.child = child
    const decoder = new FrameDecoder()
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      for (const message of decoder.push(chunk) as SetupMessage[]) void this.onMessage(message, ui)
    })
    socket.on('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('the setup process ended'))
      this.pending.clear()
    })
  }

  static async open(process: SetupProcess, ui: SetupUi, connectTimeoutMs = 240_000): Promise<SetupSession> {
    const pipeName = pipePath()
    const server = net.createServer()
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(pipeName, resolve))
    const child = spawn(process.command, [...process.args], {
      cwd: process.cwd,
      env: { ...globalThis.process.env, ...process.env, [SETUP_PIPE_ENV]: pipeName },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr!.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-2000) })
    try {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`dsh did not start within ${connectTimeoutMs / 1000} s`)), connectTimeoutMs)
        server.once('connection', (s) => {
          clearTimeout(timer)
          resolve(s)
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`dsh exited with code ${code} before setup could connect:\n${stderr}`))
        })
      })
      return new SetupSession(server, socket, child, ui)
    } catch (error) {
      killTree(child)
      server.close()
      throw error
    }
  }

  call<T>(request: RequestBody): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: v => resolve(v as T), reject })
      this.socket.write(encodeFrame({ id, ...request }))
    })
  }

  close(): void {
    this.socket.destroy()
    this.server.close()
    killTree(this.child)
  }

  private async onMessage(message: SetupMessage, ui: SetupUi): Promise<void> {
    if ('event' in message) {
      if (message.event === 'notice') return ui.notice(message.message, message.url, message.code)
      const answer = await ui.prompt(message.kind, message.message, message.options)
      this.socket.write(encodeFrame(answer === null
        ? { op: 'decline', promptId: message.promptId }
        : { op: 'answer', promptId: message.promptId, value: answer }))
      return
    }
    const waiter = this.pending.get(message.id)
    this.pending.delete(message.id)
    if (!waiter) return
    if (message.ok) waiter.resolve(message.result)
    else waiter.reject(new Error(message.error))
  }
}

function pipePath(): string {
  const id = randomBytes(8).toString('hex')
  return process.platform === 'win32' ? String.raw`\\.\pipe\daemon-setup-` + id : `/tmp/daemon-setup-${id}.sock`
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
  else child.kill('SIGKILL')
}

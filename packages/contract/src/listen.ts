import { mkdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import { dirname } from 'node:path'

/**
 * Binds `server` to a kernel, hands or lock pipe. On Windows a named pipe needs no folder and dies
 * with its process. A Unix socket is a file: its folder may not exist yet, and a process killed
 * without cleanup (SIGKILL, OOM) leaves the file behind, so every later bind fails EADDRINUSE. A
 * leftover file nobody answers on is removed and the bind retried once; a live listener still
 * makes the bind fail, which keeps binding a single-instance lock.
 */
export async function listenPipe(server: net.Server, pipeName: string): Promise<void> {
  if (process.platform === 'win32') return bind(server, pipeName)
  mkdirSync(dirname(pipeName), { recursive: true })
  try {
    return await bind(server, pipeName)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || await answers(pipeName)) throw error
  }
  rmSync(pipeName, { force: true })
  return bind(server, pipeName)
}

function bind(server: net.Server, pipeName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipeName, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function answers(pipeName: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(pipeName)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listenPipe } from '../src/listen.ts'

const posix = process.platform !== 'win32'
const servers: net.Server[] = []
const dirs: string[] = []

function pipePath(name: string): string {
  if (!posix) return String.raw`\\.\pipe\daemon-listen-test-` + name + process.pid
  const dir = mkdtempSync(join(tmpdir(), 'daemon-listen-'))
  dirs.push(dir)
  return join(dir, 'nested', 'rpc.sock')
}

function server(): net.Server {
  const s = net.createServer(socket => socket.destroy())
  servers.push(s)
  return s
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => s.close(resolve))))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('listenPipe', () => {
  it('refuses a second listener while the first is alive (the single-instance lock)', async () => {
    const pipe = pipePath('live')
    await listenPipe(server(), pipe)
    await expect(listenPipe(server(), pipe)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  })

  it.skipIf(!posix)('creates the socket folder when it does not exist yet', async () => {
    const pipe = pipePath('folder')
    await listenPipe(server(), pipe)
    expect(existsSync(pipe)).toBe(true)
  })

  it.skipIf(!posix)('replaces a socket file left by a killed process', async () => {
    const pipe = pipePath('stale')
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs'); fs.mkdirSync(require('node:path').dirname(${JSON.stringify(pipe)}), { recursive: true })
      require('node:net').createServer().listen(${JSON.stringify(pipe)}, () => console.log('ready'))
    `], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise(resolve => child.stdout.once('data', resolve))
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('exit', resolve))
    expect(existsSync(pipe)).toBe(true)

    const s = server()
    await listenPipe(s, pipe)
    expect(s.listening).toBe(true)
  })
})

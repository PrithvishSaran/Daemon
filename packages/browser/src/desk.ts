import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

/**
 * The display behind the in-app browser: TigerVNC's Xvnc (an X server and VNC server in one), shown
 * in the app by noVNC through websockify. All stock Ubuntu packages (`tigervnc-standalone-server
 * tigervnc-tools x11-xserver-utils novnc websockify`); daemon only starts and steers them.
 *
 * Xvnc takes the viewer's resize requests, so the screen can match the panel pixel for pixel, or be
 * set to a fixed mode with `xrandr`; its frame rate is fixed per start, so a new rate restarts it.
 *
 * Other accounts on the machine stay out: X takes only clients holding its cookie (a 0600 file), VNC
 * a password made fresh at each start (the app's panel gets it from the service, behind the app's own
 * sign-in), everything listens on loopback, and browser sessions are kept off these ports by the
 * filter proxy (`blockedPorts`). The app reaches noVNC at `/vnc/` through Caddy's link-key gate.
 */

export interface DeskConfig {
  readonly display: number
  readonly vncPort: number
  readonly webPort: number
  readonly width: number
  readonly height: number
  readonly novncDir: string
}

export const DESK: DeskConfig = { display: 77, vncPort: 5977, webPort: 6080, width: 1280, height: 800, novncDir: '/usr/share/novnc' }

/** Frame rates the owner can pick: never below 30 (owner), Xvnc's own default is 60. */
export const FRAME_RATES = [30, 60] as const
/** Fixed screen sizes Xvnc lists as modes; anything else comes from the viewer's own resize. */
export const MODES = ['1280x720', '1280x800', '1600x900', '1920x1080', '1920x1200'] as const

const BINARIES = ['/usr/bin/Xvnc', '/usr/bin/vncpasswd', '/usr/bin/xrandr', '/usr/bin/websockify']
const READY_MS = 15_000
const run = promisify(execFile)

/** Whether this machine has the packages (Linux servers with them installed). */
export function deskAvailable(config: DeskConfig = DESK, exists: (path: string) => boolean = existsSync): boolean {
  return process.platform === 'linux' && BINARIES.every(exists) && exists(config.novncDir)
}

/** One `FamilyWild` MIT-MAGIC-COOKIE-1 entry in Xauthority's format: any host, this display. */
export function xauthority(display: number, cookie: Buffer): Buffer {
  const field = (value: Buffer) => Buffer.concat([Buffer.from([value.length >> 8, value.length & 0xff]), value])
  return Buffer.concat([
    Buffer.from([0xff, 0xff]),
    field(Buffer.alloc(0)),
    field(Buffer.from(String(display))),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')),
    field(cookie),
  ])
}

/** The commands that make up the display, in start order. */
export function deskCommands(config: DeskConfig, files: { auth: string, password: string }, fps: number): Array<{ name: string, command: string, args: string[], port: number }> {
  return [
    {
      name: 'xvnc',
      command: '/usr/bin/Xvnc',
      args: [
        `:${config.display}`, '-geometry', `${config.width}x${config.height}`, '-depth', '24', '-auth', files.auth, '-nolisten', 'tcp',
        '-rfbport', String(config.vncPort), '-localhost', '-SecurityTypes', 'VncAuth', '-PasswordFile', files.password,
        // Chromium reports exactly what it redrew, so Xvnc's own pixel comparison only costs CPU.
        '-AcceptSetDesktopSize', '-AlwaysShared', '-CompareFB', '0', '-FrameRate', String(fps),
      ],
      port: config.vncPort,
    },
    { name: 'websockify', command: '/usr/bin/websockify', args: ['--web', config.novncDir, `127.0.0.1:${config.webPort}`, `127.0.0.1:${config.vncPort}`], port: config.webPort },
  ]
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

export class Desk {
  private readonly config: DeskConfig
  private readonly dir: string
  private children: ChildProcess[] = []
  private starting: Promise<void> | null = null
  private secret: string | null = null
  /** The frame rate the next start uses. */
  fps: number = 30
  /** The fixed mode last set, reapplied after a restart; null while the viewer sizes the screen. */
  mode: typeof MODES[number] | null = null

  /** `dir` holds the cookie and the password file; it is made 0700. */
  constructor(dir: string, config: DeskConfig = DESK) {
    this.dir = dir
    this.config = config
  }

  /** What a program on the desk needs in its environment. */
  get env(): Record<string, string> {
    return { DISPLAY: `:${this.config.display}`, XAUTHORITY: join(this.dir, 'Xauthority') }
  }

  get size(): { width: number, height: number } {
    return { width: this.config.width, height: this.config.height }
  }

  get running(): boolean {
    return this.children.length > 0
  }

  /** The VNC password while the desk runs; null otherwise. */
  get password(): string | null {
    return this.running ? this.secret : null
  }

  /** Starts the display unless it runs. */
  start(): Promise<void> {
    if (this.running && this.starting === null) return Promise.resolve()
    this.starting ??= this.launch().catch(async (error: unknown) => {
      await this.stop()
      throw error
    }).finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async launch(): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const files = { auth: join(this.dir, 'Xauthority'), password: join(this.dir, 'vnc-password') }
    writeFileSync(files.auth, xauthority(this.config.display, randomBytes(16)), { mode: 0o600 })
    // VNC passwords are 8 characters at most; vncpasswd -f writes the form Xvnc reads.
    this.secret = randomBytes(6).toString('base64url').slice(0, 8)
    const obscured = spawnSync('/usr/bin/vncpasswd', ['-f'], { input: `${this.secret}\n` })
    if (obscured.status !== 0) throw new Error('vncpasswd failed')
    writeFileSync(files.password, obscured.stdout, { mode: 0o600 })
    for (const step of deskCommands(this.config, files, this.fps)) {
      const child = spawn(step.command, step.args, { stdio: 'ignore', env: { ...process.env, ...this.env } })
      this.children.push(child)
      child.once('exit', () => {
        // One part gone means the desk is gone: the next start brings both back.
        if (this.children.includes(child)) void this.stop()
      })
      const started = Date.now()
      while (!(await listening(step.port))) {
        if (child.exitCode !== null) throw new Error(`${step.name} stopped at start`)
        if (Date.now() - started > READY_MS) throw new Error(`${step.name} did not start in time`)
        await new Promise(resolve => setTimeout(resolve, 150))
      }
    }
  }

  /** Sets the screen to one of `MODES`. */
  async setMode(mode: typeof MODES[number]): Promise<void> {
    await run('/usr/bin/xrandr', ['--output', 'VNC-0', '--mode', mode], { env: { ...process.env, ...this.env }, timeout: 5000 })
    this.mode = mode
  }

  async stop(): Promise<void> {
    const children = this.children.reverse()
    this.children = []
    this.secret = null
    for (const child of children) child.kill('SIGTERM')
  }
}

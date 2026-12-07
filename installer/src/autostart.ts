import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Layout } from './layout.ts'
import { UserError, probe, run, say } from './run.ts'

/**
 * Starts daemon when the person logs in, with no admin rights: the HKCU Run key on Windows, a systemd
 * user unit on Linux, a LaunchAgent on macOS. (A start at boot before anyone logs in is the elevated
 * `supervisor/scripts/boot-task.ps1` on Windows.)
 */

const NAME = 'daemon'
const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
const unitFile = () => join(homedir(), '.config', 'systemd', 'user', `${NAME}.service`)
const agentFile = () => join(homedir(), 'Library', 'LaunchAgents', `dev.${NAME}.supervisor.plist`)

/** `DAEMON_HOME` and friends travel with the entry, so the started daemon uses the same home. */
function homeEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ['DAEMON_HOME', 'DAEMON_HARNESS', 'DAEMON_HANDS_ROOT']) if (process.env[key]) env[key] = process.env[key]
  return env
}

export function autostart(l: Layout, on: boolean): void {
  const supervisor = join(l.repo, 'supervisor', 'src', 'main.ts')
  if (process.platform === 'win32') {
    if (Object.keys(homeEnv()).length > 0) throw new UserError('Autostart on Windows uses your default home; unset DAEMON_HOME/DAEMON_HARNESS or use supervisor/scripts/boot-task.ps1.')
    if (on) run('reg', ['add', RUN_KEY, '/v', NAME, '/t', 'REG_SZ', '/f', '/d', `"${process.execPath}" "${join(l.repo, 'installer', 'src', 'main.ts')}" start --no-wait`], { cwd: l.repo })
    else if (probe('reg', ['query', RUN_KEY, '/v', NAME], l.repo).ok) run('reg', ['delete', RUN_KEY, '/v', NAME, '/f'], { cwd: l.repo })
  } else if (process.platform === 'darwin') {
    const file = agentFile()
    if (on) {
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, launchAgent(supervisor, l.repo))
    } else if (existsSync(file)) {
      probe('launchctl', ['unload', file], l.repo)
      rmSync(file)
    }
  } else {
    const file = unitFile()
    if (on) {
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, systemdUnit(supervisor, l.repo))
      run('systemctl', ['--user', 'daemon-reload'], { cwd: l.repo })
      run('systemctl', ['--user', 'enable', `${NAME}.service`], { cwd: l.repo })
      say('To keep daemon running after you log out: sudo loginctl enable-linger $USER')
    } else if (existsSync(file)) {
      probe('systemctl', ['--user', 'disable', `${NAME}.service`], l.repo)
      rmSync(file)
      probe('systemctl', ['--user', 'daemon-reload'], l.repo)
    }
  }
  say(on ? 'daemon now starts when you log in.' : 'daemon no longer starts by itself.')
}

export function systemdUnit(supervisor: string, repo: string): string {
  const env = Object.entries(homeEnv()).map(([k, v]) => `Environment=${k}=${v}\n`).join('')
  return `[Unit]
Description=daemon supervisor (kernel, app, hands)

[Service]
ExecStart="${process.execPath}" "${supervisor}"
WorkingDirectory=${repo}
${env}Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`
}

export function launchAgent(supervisor: string, repo: string): string {
  const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  const env = Object.entries(homeEnv()).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.${NAME}.supervisor</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(supervisor)}</string></array>
  <key>WorkingDirectory</key><string>${xml(repo)}</string>
  <key>EnvironmentVariables</key><dict>${env}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
`
}

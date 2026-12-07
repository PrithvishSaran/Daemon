import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handsPaths } from '@daemon/contract'
import { describe, expect, it, onTestFinished } from 'vitest'
import { egressTripwire } from '../src/egress.ts'
import { watchCommand } from '../src/exec.ts'
import { type LinuxPath, type LinuxSnapshot, linuxAudit } from '../src/linux-audit.ts'
import { parseGetfacl, parseShow } from '../src/linux-snapshot.ts'

const HANDS = 990
const OWNER = 1000
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'install-hands.sh')

function path(p: string, mode: number, uid = OWNER, gid = OWNER, acl: LinuxPath['acl'] = []): LinuxPath {
  return { path: p, exists: true, mode, uid, gid, acl }
}

/** A clean install: a closed home, the grant store 0600, the runtime written by the service user only. */
function clean(): LinuxSnapshot {
  return {
    account: { name: 'dsh-hands', exists: true, uid: HANDS, gid: HANDS, groups: [HANDS] },
    secrets: [
      path('/home/daemon', 0o700),
      path('/home/daemon/.dsh', 0o755),
      path('/home/daemon/.dsh/.credentials.yaml', 0o600),
      path('/home/daemon/.daemon/os/os.db', 0o644),
    ],
    protected: [path('/opt/daemonapp', 0o755), path('/opt/node24', 0o755)],
    unit: {
      properties: { User: 'dsh-hands', NoNewPrivileges: 'yes', ProtectSystem: 'strict', PrivateTmp: 'yes', ProtectProc: 'invisible', CapabilityBoundingSet: '', InaccessiblePaths: '-/home/daemon -/srv/other' },
      fileHash: 'u1',
    },
    ruleHash: 'r1',
    baseline: { unitHash: 'u1', ruleHash: 'r1', inaccessible: ['/home/daemon', '/srv/other'] },
  }
}

describe('the Linux boot audit, static half', () => {
  it('passes a clean install; a world-readable file behind the closed home is out of reach', () => {
    expect(linuxAudit(clean())).toEqual({ ok: true, failures: [] })
  })

  it('fails closed in the planted ways', () => {
    const cases: Array<[string, (s: LinuxSnapshot) => LinuxSnapshot, RegExp]> = [
      ['a second group', s => ({ ...s, account: { ...s.account, groups: [HANDS, 27] } }), /groups other than its own \(27\)/],
      ['the credential store readable by others', s => ({ ...s, secrets: s.secrets.map(p => p.path.endsWith('.credentials.yaml') ? { ...p, mode: 0o644 } : p) }), /credentials\.yaml is readable by others/],
      ['a drop-in that removes InaccessiblePaths', s => ({ ...s, unit: { ...s.unit, properties: { ...s.unit.properties, InaccessiblePaths: '' } } }), /no longer hides \/home\/daemon/],
      ['the home opened', s => ({ ...s, secrets: s.secrets.map(p => p.path === '/home/daemon' ? { ...p, mode: 0o755 } : p) }), /\/home\/daemon is readable by others/],
      ['an ACL entry for the account', s => ({ ...s, secrets: s.secrets.map(p => p.path === '/home/daemon' ? { ...p, acl: [{ kind: 'user', id: HANDS, perms: 'rx' }] } : p) }), /through an ACL entry/],
      ['an unreadable ACL', s => ({ ...s, secrets: s.secrets.map(p => p.path === '/home/daemon/.dsh' ? { ...p, acl: null } : p) }), /ACL of \/home\/daemon\/\.dsh could not be read/],
      ['the runtime writable by its group', s => ({ ...s, protected: s.protected.map(p => p.path === '/opt/daemonapp' ? { ...p, gid: HANDS, mode: 0o775 } : p) }), /writable by the account's group/],
      ['the unit file changed', s => ({ ...s, unit: { ...s.unit, fileHash: 'u2' } }), /unit file dsh-hands\.service changed/],
      ['the rule file changed', s => ({ ...s, ruleHash: 'r2' }), /egress rule file changed/],
      ['a unit property loosened', s => ({ ...s, unit: { ...s.unit, properties: { ...s.unit.properties, NoNewPrivileges: 'no' } } }), /NoNewPrivileges is "no"/],
      ['no baseline', s => ({ ...s, baseline: null }), /no install baseline/],
      ['no account', s => ({ ...s, account: { ...s.account, exists: false, uid: null, gid: null } }), /does not exist/],
    ]
    for (const [name, plant, failure] of cases) {
      const result = linuxAudit(plant(clean()))
      expect(result.ok, name).toBe(false)
      expect(result.failures.join('\n'), name).toMatch(failure)
    }
  })

  it('reads getfacl and systemctl show output', () => {
    expect(parseGetfacl('user::rwx\nuser:990:r-x\ngroup::---\ngroup:990:rw-\nmask::rwx\nother::---\n')).toEqual([
      { kind: 'user', id: 990, perms: 'rx' }, { kind: 'group', id: 990, perms: 'rw' },
    ])
    expect(parseShow('User=dsh-hands\nCapabilityBoundingSet=\nInaccessiblePaths=-/home/daemon -/srv/other\n')).toEqual({
      User: 'dsh-hands', CapabilityBoundingSet: '', InaccessiblePaths: '-/home/daemon -/srv/other',
    })
  })
})

const bash = spawnSync('bash', ['--version']).status === 0

describe('install-hands.sh', () => {
  it.skipIf(!bash)('a dry run prints the rule, the units and the baseline, and changes nothing', () => {
    const out = execFileSync('bash', [SCRIPT, '--service-user', 'daemon', '--service-home', '/home/daemon', '--node', '/opt/node24', '--ports', '47811,47812,47813', '--hide', '/srv/other'], { encoding: 'utf8' })
    expect(out).toContain('Dry run: nothing is changed')
    expect(out).toContain('meta skuid "dsh-hands" oifname "lo" ip daddr 127.0.0.1 tcp dport { 47811, 47812, 47813 } accept')
    expect(out).toContain('meta skuid "dsh-hands" oifname "lo" ct direction reply accept')
    expect(out).toContain('meta skuid "dsh-hands" reject')
    expect(out.indexOf('ct direction reply accept')).toBeLessThan(out.indexOf('meta skuid "dsh-hands" reject'))
    expect(out).not.toContain('flush ruleset')
    expect(out).toContain('Requires=dsh-hands-audit.service')
    expect(out).toContain('ExecStart=/opt/node24/bin/node /opt/daemonapp/daemon/hands-daemon/src/main.ts --harness /opt/daemonapp/deepseek-harness --root /var/lib/dsh-hands')
    for (const line of ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'PrivateTmp=yes', 'ProtectProc=invisible', 'CapabilityBoundingSet=\n', 'InaccessiblePaths=-/home/daemon -/srv/other', 'ReadWritePaths=/var/lib/dsh-hands']) {
      expect(out).toContain(line)
    }
    expect(out).toMatch(/"inaccessible": \["\/home\/daemon", "\/srv\/other"\], "ports": \{"proxy": 47811, "baton": 47812, "broker": 47813\}/)
    expect(out).toContain('brain.ports: { proxy: 47811, baton: 47812, broker: 47813 }')
    expect(out.trimEnd().endsWith('nothing was changed')).toBe(true)
  })

  it.skipIf(!bash)('refuses bad ports, and --apply without root', () => {
    expect(spawnSync('bash', [SCRIPT, '--service-user', 'daemon', '--ports', '80,1,2']).status).toBe(2)
    const apply = spawnSync('bash', [SCRIPT, '--service-user', 'daemon', '--node', '/opt/node24', '--apply'], { encoding: 'utf8' })
    if (spawnSync('id', ['-u'], { encoding: 'utf8' }).stdout.trim() !== '0') {
      expect(apply.status).toBe(1)
      expect(apply.stderr).toContain('--apply needs root')
    }
  })
})

describe('the egress tripwire and a watch run\'s proxy', () => {
  it('says whether the kernel\'s proxy port answers', async () => {
    const server = createServer(socket => socket.end())
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const up = await egressTripwire(port)
    expect(up.proxy).toBe('up')
    expect(['open', 'blocked']).toContain(up.direct)
    expect(['open', 'blocked']).toContain(up.dns)
    await new Promise(resolve => server.close(resolve))
    expect((await egressTripwire(port)).proxy).toBe('down')
  }, 15_000)

  it('gives a watch run its proxy, and only when the job carries one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'daemon-watchproxy-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
    const paths = handsPaths(root)
    mkdirSync(paths.homesDir, { recursive: true })
    const command = process.platform === 'win32' ? 'Write-Output "proxy=$env:HTTPS_PROXY"' : 'echo "proxy=$HTTPS_PROXY"'
    const withProxy = await watchCommand(paths, { op: 'watch', watchId: 'w', cwd: root, command, timeoutSeconds: 30, proxy: 'http://watch-w:tok@127.0.0.1:47811/' })
    expect(withProxy.output).toContain('proxy=http://watch-w:tok@127.0.0.1:47811/')
    const without = await watchCommand(paths, { op: 'watch', watchId: 'w', cwd: root, command, timeoutSeconds: 30 })
    expect(without.output).toMatch(/proxy=\s*$/m)
  }, 30_000)
})

import { describe, expect, it } from 'vitest'
import { DESK, FRAME_RATES, deskAvailable, deskCommands, xauthority } from '../src/desk.ts'

describe('the in-app browser\'s display', () => {
  it('writes one any-host cookie entry for its display, in Xauthority\'s format', () => {
    const cookie = Buffer.alloc(16, 7)
    const entry = xauthority(77, cookie)
    expect([...entry.subarray(0, 4)]).toEqual([0xff, 0xff, 0, 0])
    expect(entry.subarray(4, 8).toString('latin1')).toBe('\u0000\u000277')
    expect(entry.subarray(8, 28).toString('latin1')).toBe('\u0000\u0012MIT-MAGIC-COOKIE-1')
    expect([...entry.subarray(28, 30)]).toEqual([0, 16])
    expect(entry.subarray(30)).toEqual(cookie)
  })

  it('keeps every part on loopback, behind the cookie and a password, at the chosen frame rate, open to the viewer\'s resize', () => {
    const [vnc, web] = deskCommands(DESK, { auth: '/x/Xauthority', password: '/x/pw' }, 60)
    expect(vnc!.args).toEqual(expect.arrayContaining([':77', '-nolisten', 'tcp', '-auth', '/x/Xauthority', '-localhost', '-SecurityTypes', 'VncAuth', '-PasswordFile', '/x/pw', '-AcceptSetDesktopSize']))
    expect(vnc!.args.slice(vnc!.args.indexOf('-FrameRate'))).toEqual(['-FrameRate', '60'])
    expect(vnc!.args).not.toContain('None')
    expect(web!.args).toEqual(['--web', '/usr/share/novnc', '127.0.0.1:6080', '127.0.0.1:5977'])
  })

  it('never offers less than 30 frames a second', () => {
    expect(Math.min(...FRAME_RATES)).toBe(30)
  })

  it('is offered only where the packages are', () => {
    expect(deskAvailable(DESK, () => false)).toBe(false)
    expect(deskAvailable(DESK, () => true)).toBe(process.platform === 'linux')
  })
})

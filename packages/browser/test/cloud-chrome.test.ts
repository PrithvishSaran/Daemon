import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nativeScreen, readCloudChrome } from '../src/cloud-chrome.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function file(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-cloud-'))
  dirs.push(dir)
  const path = join(dir, 'cloud-chrome.json')
  writeFileSync(path, text)
  return path
}

describe('the cloud Chrome\'s settings', () => {
  it('reads what install.sh writes', () => {
    expect(readCloudChrome(file('{"cdp":"http://127.0.0.1:9223","path":"/chrome/","password":"abc"}'))).toEqual({ cdp: 'http://127.0.0.1:9223', path: '/chrome/', password: 'abc' })
  })

  it('reads neko\'s API and the scale folder, on loopback and absolute only', () => {
    expect(readCloudChrome(file('{"cdp":"http://127.0.0.1:9223","path":"/chrome/","api":"http://127.0.0.1:8090/chrome","view":"/v","password":"abc"}')))
      .toEqual({ cdp: 'http://127.0.0.1:9223', path: '/chrome/', api: 'http://127.0.0.1:8090/chrome', view: '/v', password: 'abc' })
    expect(readCloudChrome(file('{"cdp":"http://127.0.0.1:9223","path":"/chrome/","api":"http://10.0.0.5:8090","view":"v","password":"abc"}')))
      .toEqual({ cdp: 'http://127.0.0.1:9223', path: '/chrome/', password: 'abc' })
  })

  it('makes the screen the viewer\'s device pixels at the chosen rate, sized for the encoder and inside what X takes', () => {
    expect(nativeScreen({ width: 882, height: 931, dpr: 1.5, rate: 60 })).toMatchObject({ width: 1312, height: 1396, rate: 60 })
    expect(nativeScreen({ width: 1280, height: 720, dpr: 1 })).toMatchObject({ width: 1280, height: 720, rate: 45 })
    expect(nativeScreen({ width: 3000, height: 2000, dpr: 2, rate: 144 })).toMatchObject({ width: 3840, height: 2160, rate: 60 })
    expect(nativeScreen({ width: 100, height: 50, dpr: 0.5, rate: 10 })).toMatchObject({ width: 320, height: 240, rate: 30 })
  })

  it('zooms Chrome to the pixel ratio only where the page still gets a desktop width (a phone: Chrome\'s narrowest window)', () => {
    // A narrow side panel on a 1.5x laptop: 594 device pixels wide, so no zoom: a 592-pixel page, not 395.
    expect(nativeScreen({ width: 396, height: 857, dpr: 1.5 }).scale).toBe(1)
    // A wide panel: zoom down to keep at least 1024 CSS pixels.
    expect(nativeScreen({ width: 768, height: 857, dpr: 1.5 })).toMatchObject({ width: 1152, scale: 1 })
    // Full screen on a 1.5x 1920-wide display: the full pixel ratio.
    expect(nativeScreen({ width: 1920, height: 1080, dpr: 1.5 })).toMatchObject({ width: 2880, scale: 1.5 })
    // A phone (390 CSS pixels at 3x, touch): a 500-pixel page, in quarter steps.
    expect(nativeScreen({ width: 390, height: 700, dpr: 3, touch: true })).toMatchObject({ width: 1168, scale: 2.25 })
  })

  it('takes DevTools on loopback only, and nothing half-written', () => {
    expect(readCloudChrome(file('{"cdp":"http://10.0.0.5:9223","path":"/chrome/","password":"abc"}'))).toBeNull()
    expect(readCloudChrome(file('{"cdp":"http://127.0.0.1:9223","path":"chrome","password":"abc"}'))).toBeNull()
    expect(readCloudChrome(file('{"cdp":"http://127.0.0.1:9223","path":"/chrome/","password":""}'))).toBeNull()
    expect(readCloudChrome(file('{"cdp":'))).toBeNull()
    expect(readCloudChrome(join(tmpdir(), 'no-such-cloud-chrome.json'))).toBeNull()
  })
})

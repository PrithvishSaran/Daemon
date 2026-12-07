import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import tls from 'node:tls'
import type { Probe, WatchSpec } from './compile.ts'
import { githubChecks } from './github.ts'

/**
 * Watch probes and the judgement of their result by code. Probes the kernel runs itself
 * send no body, no custom header and no credential (the GitHub checks read with the GitHub
 * platform's token only). A probe that cannot run is `unknown`: never healthy, never a failure.
 */

export type Measured = { readonly value: Record<string, unknown>, readonly output?: string } | { readonly unknown: string }

export interface Judged {
  readonly result: 'ok' | 'fail' | 'unknown'
  readonly value: Record<string, unknown> | null
  readonly detail: string
}

const DAY_MS = 86_400_000

export async function runKernelProbe(probe: Probe, ctx: { sitePath: string | null, osHome: string, githubToken: () => string | undefined }): Promise<Measured> {
  try {
    switch (probe.kind) {
      case 'http': {
        const started = Date.now()
        const res = await fetch(probe.url, { method: probe.method, signal: AbortSignal.timeout(probe.timeoutSeconds * 1000), redirect: 'follow' })
        const body = probe.method === 'GET' ? await res.text() : ''
        return { value: { status: res.status, ms: Date.now() - started, bodyHash: createHash('sha256').update(body).digest('hex').slice(0, 16) }, output: body.slice(-4096) }
      }
      case 'tls': return { value: { days: await certDays(probe.host, probe.port) } }
      case 'disk': {
        const path = probe.path ?? ctx.sitePath ?? ctx.osHome
        const fs = statfsSync(path)
        return { value: { freeGb: Math.round((fs.bavail * fs.bsize) / 1e8) / 10 } }
      }
      case 'file-age': {
        if (!existsSync(probe.path)) return { unknown: `${probe.path} does not exist` }
        const stat = statSync(probe.path)
        const newest = stat.isDirectory()
          ? Math.max(stat.mtimeMs, ...readdirSync(probe.path).map(f => statSync(join(probe.path, f)).mtimeMs))
          : stat.mtimeMs
        return { value: { hours: Math.round((Date.now() - newest) / 360_000) / 10 } }
      }
      case 'github-checks': {
        const token = ctx.githubToken()
        if (token === undefined) return { unknown: 'the GitHub platform is not connected' }
        return await githubChecks(probe.repo, probe.branch, token)
      }
      default: return { unknown: `${probe.kind} runs in the hands world` }
    }
  } catch (error) {
    return { unknown: (error instanceof Error ? error.message : String(error)).slice(0, 200) }
  }
}

function certDays(host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, timeout: 10_000 }, () => {
      const cert = socket.getPeerCertificate()
      socket.end()
      if (!cert?.valid_to) return reject(new Error('no certificate'))
      resolve(Math.floor((Date.parse(cert.valid_to) - Date.now()) / DAY_MS))
    })
    socket.once('error', reject)
    socket.once('timeout', () => {
      socket.destroy()
      reject(new Error('timed out'))
    })
  })
}

/** What a hands-world run measured, as a value. */
export function handsValue(probe: Probe, run: { exitCode: number | null, output: string, timedOut: boolean, ms: number }): Measured {
  if (run.timedOut) return { unknown: 'timed out' }
  if (probe.kind === 'command') {
    const value: Record<string, unknown> = { exit: run.exitCode, ms: run.ms, hash: createHash('sha256').update(run.output).digest('hex').slice(0, 16) }
    if (probe.extract) {
      const m = new RegExp(probe.extract).exec(run.output)
      if (m?.[1] !== undefined && Number.isFinite(Number(m[1]))) value.number = Number(m[1])
    }
    return { value, output: run.output.slice(-4096) }
  }
  if (probe.kind === 'git') {
    if (run.exitCode !== 0) return { unknown: `git exited ${String(run.exitCode)}: ${run.output.trim().split('\n').at(-1)?.slice(0, 160) ?? ''}` }
    const days = Number(run.output.trim().split(/\s+/).at(-1))
    return Number.isFinite(days) ? { value: { days } } : { unknown: 'git gave no age' }
  }
  try {
    const counts = auditCounts(run.output)
    return { value: counts, output: run.output.slice(-4096) }
  } catch {
    return { unknown: 'the audit output could not be read' }
  }
}

/** npm and pnpm `audit --json`: advisory counts by severity. */
function auditCounts(output: string): { high: number, critical: number } {
  const json = JSON.parse(output.slice(output.indexOf('{'))) as { metadata?: { vulnerabilities?: Record<string, number> } }
  const v = json.metadata?.vulnerabilities ?? {}
  return { high: Number(v.high ?? 0), critical: Number(v.critical ?? 0) }
}

/** The probe's value against `expect`, with the defaults of the starter pack. */
export function judge(spec: WatchSpec, measured: Measured, lastValue: Record<string, unknown> | null): Judged {
  if ('unknown' in measured) return { result: 'unknown', value: null, detail: measured.unknown }
  const v = measured.value
  const e = spec.expect
  const fails: string[] = []
  const num = (key: string) => Number(v[key])
  switch (spec.probe.kind) {
    case 'command':
      if (e.changed === false) {
        if (lastValue !== null && lastValue.hash !== v.hash) fails.push('the output changed')
        break
      }
      if (e.number) {
        if (v.number === undefined) fails.push('no number in the output')
        else if (e.number.max !== undefined && num('number') > e.number.max) fails.push(`${num('number')} is over ${e.number.max}`)
        else if (e.number.min !== undefined && num('number') < e.number.min) fails.push(`${num('number')} is under ${e.number.min}`)
      }
      if (e.outputMatches !== undefined && !new RegExp(e.outputMatches).test(measured.output ?? '')) fails.push('the output does not match')
      if ((e.exit ?? (e.number || e.outputMatches ? undefined : 0)) !== undefined && v.exit !== (e.exit ?? 0)) fails.push(`exit ${String(v.exit)}`)
      break
    case 'git': if (num('days') > (e.maxDays ?? 3)) fails.push(`${num('days')} days old`); break
    case 'deps':
      if (num('critical') > (e.critical ?? 0)) fails.push(`${num('critical')} critical advisories`)
      if (num('high') > (e.high ?? 0)) fails.push(`${num('high')} high advisories`)
      break
    case 'http':
      if (num('status') !== (e.status ?? 200)) fails.push(`status ${num('status')}`)
      if (e.maxMs !== undefined && num('ms') > e.maxMs) fails.push(`${num('ms')} ms`)
      if (e.json) {
        const got = jsonAt(measured.output ?? '', e.json.path)
        if (got !== e.json.equals) fails.push(`${e.json.path} is ${JSON.stringify(got)}`)
      }
      break
    case 'tls': if (num('days') < (e.minDays ?? 14)) fails.push(`${num('days')} days left`); break
    case 'disk': if (num('freeGb') < (e.minGb ?? 10)) fails.push(`${num('freeGb')} GB free`); break
    case 'file-age': if (num('hours') > (e.maxHours ?? 26)) fails.push(`${num('hours')} hours old`); break
    case 'github-checks': if (v.state !== (e.state ?? 'success')) fails.push(`checks are ${String(v.state)}`); break
  }
  return { result: fails.length === 0 ? 'ok' : 'fail', value: v, detail: fails.join('; ') || 'ok' }
}

function jsonAt(text: string, path: string): unknown {
  try {
    return path.split(/[.[\]]/).filter(Boolean).reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), JSON.parse(text))
  } catch {
    return undefined
  }
}

/** A git probe's line in the hands shell (`HANDS_SHELL`): days since the last commit while uncommitted, or since the oldest unpushed one. */
export function gitLine(check: string, platform: string): string {
  if (platform === 'win32') {
    return check === 'uncommitted-age'
      ? 'if (git status --porcelain) { $t = git log -1 --format=%ct; if (-not $t) { $t = 0 }; [math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - [long]$t) / 86400) } else { 0 }'
      : '$t = git log "@{u}..HEAD" --format=%ct | Select-Object -Last 1; if ($t) { [math]::Floor(([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - [long]$t) / 86400) } else { 0 }'
  }
  return check === 'uncommitted-age'
    ? 'if [ -n "$(git status --porcelain)" ]; then t=$(git log -1 --format=%ct); echo $(( ($(date +%s) - ${t:-0}) / 86400 )); else echo 0; fi'
    : 't=$(git log "@{u}..HEAD" --format=%ct | tail -n 1); if [ -n "$t" ]; then echo $(( ($(date +%s) - t) / 86400 )); else echo 0; fi'
}

/** The fixed hands-world command line for a git or deps probe, for the shell of the site's machine; a command probe's is the owner's own. */
export function handsCommand(probe: Probe, packageManager: string | null, platform: string): string | null {
  switch (probe.kind) {
    case 'command': return probe.run
    case 'git': return gitLine(probe.check, platform)
    case 'deps': return packageManager === 'pnpm' ? 'pnpm audit --json' : packageManager === 'npm' ? 'npm audit --json' : null
    default: return null
  }
}

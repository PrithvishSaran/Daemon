import { z } from 'zod'

/**
 * Routine timing, with the kinds dsh Schedule uses that a standing order needs:
 * `cron` (five fields, in a time zone), `daily`, `weekly`, `every`, `at`. Times are matched to the
 * minute in the routine's zone (the machine's zone when none is given). `rrule` and `after` are not
 * supported yet.
 */

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

export const TimingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cron'), cron: z.object({ expression: z.string().min(9).max(100), time_zone: z.string().optional() }).strict() }).strict(),
  z.object({ kind: z.literal('daily'), at: HHMM, time_zone: z.string().optional() }).strict(),
  z.object({ kind: z.literal('weekly'), days: z.array(z.enum(DAYS)).min(1), at: HHMM, time_zone: z.string().optional() }).strict(),
  z.object({ kind: z.literal('every'), minutes: z.number().int().min(5).max(7 * 24 * 60) }).strict(),
  z.object({ kind: z.literal('at'), at: z.iso.datetime({ offset: true }) }).strict(),
  /** Never on the clock: only when a watch names this routine in `then`. */
  z.object({ kind: z.literal('on-watch') }).strict(),
])

export type Timing = z.infer<typeof TimingSchema>

interface Wall { minute: number, hour: number, day: number, month: number, weekday: number }

const formatters = new Map<string, Intl.DateTimeFormat>()

function wallClock(at: Date, timeZone: string | undefined): Wall {
  const key = timeZone ?? ''
  let format = formatters.get(key)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short' })
    formatters.set(key, format)
  }
  const parts = Object.fromEntries(format.formatToParts(at).map(p => [p.type, p.value]))
  return {
    minute: Number(parts.minute), hour: Number(parts.hour), day: Number(parts.day), month: Number(parts.month),
    weekday: DAYS.indexOf(String(parts.weekday).toLowerCase().slice(0, 3) as typeof DAYS[number]),
  }
}

/** One cron field as the set of values it allows (`*`, lists, ranges, steps). */
function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>()
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/')
    const step = stepText === undefined ? 1 : Number(stepText)
    let [lo, hi] = range === '*' ? [min, max] : range!.split('-').map(Number) as [number, number | undefined]
    hi ??= stepText === undefined ? lo : max
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || !Number.isInteger(step) || step < 1 || lo < min || hi > max || lo > hi) {
      throw new Error(`bad cron field "${text}"`)
    }
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

export function parseCron(expression: string): (w: Wall) => boolean {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error('a cron expression has five fields: minute hour day month weekday')
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string]
  const minutes = field(m, 0, 59)
  const hours = field(h, 0, 23)
  const days = field(dom, 1, 31)
  const months = field(mon, 1, 12)
  const weekdays = new Set([...field(dow, 0, 7)].map(d => d % 7))
  // Standard cron: when both day fields are restricted, either may match.
  const anyDay = dom === '*' || dow === '*'
  return w => minutes.has(w.minute) && hours.has(w.hour) && months.has(w.month)
    && (anyDay ? days.has(w.day) && weekdays.has(w.weekday) : days.has(w.day) || weekdays.has(w.weekday))
}

/** Validates the timing now, so a bad file is refused at compile time rather than at run time. */
export function checkTiming(timing: Timing): void {
  if (timing.kind === 'cron') parseCron(timing.cron.expression)
  const zone = timingZone(timing)
  if (zone !== undefined) new Intl.DateTimeFormat('en-US', { timeZone: zone })
}

/** The routine's time zone; undefined means the machine's. */
export function timingZone(timing: Timing): string | undefined {
  return 'time_zone' in timing ? timing.time_zone : timing.kind === 'cron' ? timing.cron.time_zone : undefined
}

const MINUTE = 60_000

/**
 * The occurrences in `(after, until]`, oldest first, at most `limit` of them. Calendar kinds are
 * matched minute by minute in their zone, so the caller keeps the window short (it advances a cursor).
 * `every` counts from `anchor` (when the routine was compiled).
 */
export function occurrencesBetween(timing: Timing, after: Date, until: Date, anchor: Date, limit: number): Date[] {
  const out: Date[] = []
  if (timing.kind === 'on-watch') return out
  if (timing.kind === 'at') {
    const at = new Date(timing.at)
    if (at > after && at <= until) out.push(at)
    return out
  }
  if (timing.kind === 'every') {
    const step = timing.minutes * MINUTE
    let n = Math.max(1, Math.floor((after.getTime() - anchor.getTime()) / step) + 1)
    for (let t = anchor.getTime() + n * step; t <= until.getTime() && out.length < limit; t = anchor.getTime() + ++n * step) out.push(new Date(t))
    return out
  }
  const match = timing.kind === 'cron'
    ? parseCron(timing.cron.expression)
    : timing.kind === 'daily'
      ? (w: Wall) => w.hour * 60 + w.minute === toMinutes(timing.at)
      : (w: Wall) => w.hour * 60 + w.minute === toMinutes(timing.at) && timing.days.includes(DAYS[w.weekday]!)
  const zone = timing.kind === 'cron' ? timing.cron.time_zone : timing.time_zone
  for (let t = Math.floor(after.getTime() / MINUTE) * MINUTE + MINUTE; t <= until.getTime() && out.length < limit; t += MINUTE) {
    if (match(wallClock(new Date(t), zone))) out.push(new Date(t))
  }
  return out
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number) as [number, number]
  return h * 60 + m
}

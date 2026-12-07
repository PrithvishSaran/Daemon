/**
 * Due dates parsed by code, never by a model. Local time, since the owner's day is
 * what "tomorrow" means. Returns the first date expression in a sentence and the exact words it came
 * from, so the caller can show and strip them.
 */

export interface Due {
  /** `YYYY-MM-DD`, or `YYYY-MM-DDTHH:MM` when a time was given. */
  readonly at: string
  /** The exact substring the date came from. */
  readonly text: string
  readonly index: number
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10 }

// Full names only: "sat", "sun" and "wed" are ordinary words too.
const WEEKDAY = String.raw`(monday|tuesday|tues|wednesday|thursday|thurs|friday|saturday|sunday)`
const MONTH = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`
const ORDINAL = String.raw`(\d{1,2})(?:st|nd|rd|th)?`
const TIME = String.raw`(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|at\s+(\d{1,2}):(\d{2})\b`

type DateRule = { re: RegExp, date: (m: RegExpExecArray, now: Date) => Date | null }

const DATE_RULES: DateRule[] = [
  { re: /\b(\d{4})-(\d{2})-(\d{2})\b/i, date: m => new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) },
  { re: new RegExp(String.raw`\b${ORDINAL}\s+(?:of\s+)?${MONTH}(?:\s+(\d{4}))?`, 'i'), date: (m, now) => monthDay(now, m[2]!, Number(m[1]), m[3]) },
  { re: new RegExp(String.raw`\b${MONTH}\s+${ORDINAL}\b(?:,?\s+(\d{4}))?`, 'i'), date: (m, now) => monthDay(now, m[1]!, Number(m[2]), m[3]) },
  { re: /\b(?:end of (?:the )?day|eod|today|tonight|this (?:morning|afternoon|evening))\b/i, date: (_m, now) => startOfDay(now) },
  { re: /\b(?:tomorrow|tmrw|tmr)\b/i, date: (_m, now) => addDays(startOfDay(now), 1) },
  { re: /\b(?:end of (?:the )?week|eow)\b/i, date: (_m, now) => nextWeekday(now, 5, true) },
  { re: /\b(?:this )?weekend\b/i, date: (_m, now) => nextWeekday(now, 6, true) },
  { re: /\bend of (?:the )?month\b/i, date: (_m, now) => new Date(now.getFullYear(), now.getMonth() + 1, 0) },
  { re: /\bnext week\b/i, date: (_m, now) => addDays(startOfDay(now), 8 - (now.getDay() === 0 ? 7 : now.getDay())) },
  { re: /\bnext month\b/i, date: (_m, now) => new Date(now.getFullYear(), now.getMonth() + 1, 1) },
  { re: /\bin\s+(\d+|a|an|one|two|three|four|five|six|seven|ten)\s+(day|days|week|weeks)\b/i, date: (m, now) => {
    const n = NUMBER_WORDS[m[1]!.toLowerCase()] ?? Number(m[1])
    return addDays(startOfDay(now), m[2]!.toLowerCase().startsWith('week') ? 7 * n : n)
  } },
  { re: new RegExp(String.raw`\bnext\s+${WEEKDAY}\b`, 'i'), date: (m, now) => {
    const target = WEEKDAYS.indexOf(m[1]!.slice(0, 3).toLowerCase())
    const thisWeekMonday = addDays(startOfDay(now), -((now.getDay() + 6) % 7))
    return addDays(thisWeekMonday, 7 + (target + 6) % 7)
  } },
  { re: new RegExp(String.raw`\b(?:this\s+|on\s+)?${WEEKDAY}\b`, 'i'), date: (m, now) => nextWeekday(now, WEEKDAYS.indexOf(m[1]!.slice(0, 3).toLowerCase()), false) },
]

/** The first date (and time, if any) in `sentence`, relative to `now`. */
export function findDue(sentence: string, now: Date): Due | null {
  let best: { date: Date, index: number, text: string } | null = null
  for (const rule of DATE_RULES) {
    const m = rule.re.exec(sentence)
    if (!m) continue
    const date = rule.date(m, now)
    if (!date || Number.isNaN(date.getTime())) continue
    if (!best || m.index < best.index) best = { date, index: m.index, text: m[0] }
  }
  const time = new RegExp(TIME, 'i').exec(sentence)
  const clock = time ? clockOf(time) : null
  if (!best && !clock) return null
  if (!best) {
    // A time with no date: today, or tomorrow once that time has passed.
    const today = startOfDay(now)
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), clock!.h, clock!.m)
    const date = at.getTime() <= now.getTime() ? addDays(today, 1) : today
    return { at: `${ymd(date)}T${hm(clock!)}`, text: time![0], index: time!.index }
  }
  const text = clock && time ? joinSpans(sentence, best, time) : best.text
  return { at: clock ? `${ymd(best.date)}T${hm(clock)}` : ymd(best.date), text, index: Math.min(best.index, time && clock ? time.index : best.index) }
}

function clockOf(m: RegExpExecArray): { h: number, m: number } | null {
  if (m[4] !== undefined) return valid(Number(m[4]), Number(m[5]))
  let h = Number(m[1])
  const min = m[2] === undefined ? 0 : Number(m[2])
  const ampm = m[3]!.toLowerCase()
  if (h < 1 || h > 12) return null
  if (ampm === 'pm' && h !== 12) h += 12
  if (ampm === 'am' && h === 12) h = 0
  return valid(h, min)
}

function valid(h: number, m: number): { h: number, m: number } | null {
  return h >= 0 && h < 24 && m >= 0 && m < 60 ? { h, m } : null
}

/** "Friday at 5pm": the date and time spans plus whatever lies between them, as written. */
function joinSpans(sentence: string, a: { index: number, text: string }, b: RegExpExecArray): string {
  const start = Math.min(a.index, b.index)
  const end = Math.max(a.index + a.text.length, b.index + b[0].length)
  const joined = sentence.slice(start, end)
  return joined.length <= a.text.length + b[0].length + 4 ? joined : a.text
}

function monthDay(now: Date, monthName: string, day: number, year: string | undefined): Date | null {
  const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase())
  if (month < 0 || day < 1 || day > 31) return null
  if (year) return new Date(Number(year), month, day)
  const thisYear = new Date(now.getFullYear(), month, day)
  // A date more than a month in the past means next year ("by 3 Jan" said in November).
  return thisYear.getTime() < addDays(startOfDay(now), -31).getTime() ? new Date(now.getFullYear() + 1, month, day) : thisYear
}

/** The next `weekday` strictly after today; with `orToday`, today counts too. */
function nextWeekday(now: Date, weekday: number, orToday: boolean): Date {
  const today = startOfDay(now)
  let delta = (weekday - today.getDay() + 7) % 7
  if (delta === 0 && !orToday) delta = 7
  return addDays(today, delta)
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function hm(c: { h: number, m: number }): string {
  return `${pad(c.h)}:${pad(c.m)}`
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

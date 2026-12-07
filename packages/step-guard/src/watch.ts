/**
 * Watches model replies as they stream and says when one has run away: streaming longer than
 * `maxMinutes`, longer than `maxChars` of text and tool-call arguments, or repeating the same block of
 * text over and over. Pure: the plugin feeds it frames and a clock and acts on its verdicts.
 */

export interface GuardLimits {
  /** One reply streaming longer than this is stopped. */
  readonly maxMinutes: number
  /** Text plus tool-call arguments in one reply (reasoning is not counted). */
  readonly maxChars: number
  /** A 120-character block found this many times in the last 6,000 characters is a loop. */
  readonly repeats: number
}

export const DEFAULT_LIMITS: GuardLimits = { maxMinutes: 10, maxChars: 150_000, repeats: 8 }

export type Verdict =
  | { readonly kind: 'time', readonly minutes: number, readonly chars: number }
  | { readonly kind: 'size', readonly minutes: number, readonly chars: number }
  | { readonly kind: 'loop', readonly minutes: number, readonly chars: number, readonly sample: string }

interface Attempt { startedAt: number, chars: number, tail: string, checkedAt: number, tripped: boolean }

const TAIL = 6000
const BLOCK = 120

/** How often `needle` occurs in `hay` without overlapping. */
function count(hay: string, needle: string): number {
  let n = 0
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) n++
  return n
}

export class StepWatch {
  private readonly limits: GuardLimits
  private readonly attempts = new Map<string, Attempt>()

  constructor(limits: GuardLimits = DEFAULT_LIMITS) {
    this.limits = limits
  }

  start(attempt: string, now: number): void {
    this.attempts.set(attempt, { startedAt: now, chars: 0, tail: '', checkedAt: 0, tripped: false })
  }

  end(attempt: string): void {
    this.attempts.delete(attempt)
  }

  /** Adds streamed text or tool-call arguments; returns a verdict the first time a limit is passed. */
  add(attempt: string, text: string, now: number): Verdict | null {
    const a = this.attempts.get(attempt)
    if (a === undefined || a.tripped) return null
    a.chars += text.length
    a.tail = (a.tail + text).slice(-TAIL)
    const minutes = (now - a.startedAt) / 60_000
    if (a.chars > this.limits.maxChars) return this.trip(a, { kind: 'size', minutes, chars: a.chars })
    // The loop check runs every 1,000 new characters, once the tail is full enough to judge.
    if (a.tail.length >= TAIL && a.chars - a.checkedAt >= 1000) {
      a.checkedAt = a.chars
      const block = a.tail.slice(-BLOCK)
      if (block.trim().length >= 20 && count(a.tail, block) >= this.limits.repeats) return this.trip(a, { kind: 'loop', minutes, chars: a.chars, sample: block.trim().slice(0, 80) })
    }
    return this.check(a, now)
  }

  /** The clock check, for replies still streaming (or silent) between chunks. */
  tick(now: number): Array<{ attempt: string, verdict: Verdict }> {
    const out: Array<{ attempt: string, verdict: Verdict }> = []
    for (const [attempt, a] of this.attempts) {
      const verdict = a.tripped ? null : this.check(a, now)
      if (verdict !== null) out.push({ attempt, verdict })
    }
    return out
  }

  private check(a: Attempt, now: number): Verdict | null {
    const minutes = (now - a.startedAt) / 60_000
    return minutes > this.limits.maxMinutes ? this.trip(a, { kind: 'time', minutes, chars: a.chars }) : null
  }

  private trip(a: Attempt, verdict: Verdict): Verdict {
    a.tripped = true
    return verdict
  }
}

/** What happened, for the turn's recorded stop reason and the note to the model. */
export function describe(verdict: Verdict): string {
  const size = `${Math.round(verdict.chars / 1000)}k characters`
  const time = `${Math.max(1, Math.round(verdict.minutes))} min`
  if (verdict.kind === 'loop') return `the reply was repeating the same text over and over (${size} in ${time}), e.g. "${verdict.sample}"`
  if (verdict.kind === 'size') return `the reply grew past ${size} in one go (${time})`
  return `one reply had been generating for ${time} without finishing (${size} so far)`
}

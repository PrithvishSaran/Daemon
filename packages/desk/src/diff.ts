/**
 * A unified diff for one contiguous change, in the form `git apply` accepts. `propose_edit` has
 * str_replace semantics, so the change is always one region: common leading and trailing lines are
 * context, the rest is the hunk. Line endings are kept byte for byte (CRLF files stay CRLF).
 */

const CONTEXT = 3

export function unifiedDiff(path: string, before: string, after: string): string {
  const a = lines(before)
  const b = lines(after)
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const ctxBefore = Math.min(CONTEXT, prefix)
  const ctxAfter = Math.min(CONTEXT, suffix)
  const from = prefix - ctxBefore
  const oldEnd = a.length - suffix + ctxAfter
  const newEnd = b.length - suffix + ctxAfter
  const oldCount = oldEnd - from
  const newCount = newEnd - from

  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -${range(from, oldCount)} +${range(from, newCount)} @@`].map(l => `${l}\n`)
  for (let i = from; i < prefix; i++) out.push(line(' ', a[i]!))
  for (let i = prefix; i < a.length - suffix; i++) out.push(line('-', a[i]!))
  for (let i = prefix; i < b.length - suffix; i++) out.push(line('+', b[i]!))
  for (let i = a.length - suffix; i < oldEnd; i++) out.push(line(' ', a[i]!))
  return out.join('')
}

/** Lines with their `\n` kept, so "last line without a newline" compares as a different line. */
function lines(text: string): string[] {
  return text === '' ? [] : text.match(/[^\n]*\n|[^\n]+$/g)!
}

function line(mark: string, text: string): string {
  return text.endsWith('\n') ? `${mark}${text}` : `${mark}${text}\n\\ No newline at end of file\n`
}

/** `start,count` (1-based); an empty side is `n,0` where n is the line before it. */
function range(from: number, count: number): string {
  return count === 0 ? `${from},0` : `${from + 1},${count}`
}

/** Replaces the one occurrence of `old`; refuses zero or several, as str_replace does. */
export function replaceOnce(content: string, old: string, replacement: string): string {
  if (old === '') throw new Error('`old` must not be empty')
  const at = content.indexOf(old)
  if (at < 0) throw new Error('`old` does not occur in the file')
  if (content.indexOf(old, at + 1) >= 0) throw new Error('`old` occurs more than once; include more surrounding text')
  return content.slice(0, at) + replacement + content.slice(at + old.length)
}

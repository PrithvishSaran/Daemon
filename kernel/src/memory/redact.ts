/**
 * Secret redaction before anything is stored in memory. Ported from dsh-honcho's
 * `src/redact.ts`, itself a port of claude-honcho's.
 * Regex-based, so a novel secret format can still pass; it is a floor, not a guarantee.
 */

interface RedactRule {
  readonly pattern: RegExp
  readonly replacement: string
}

/** Names that mark a value as secret; `tokens` (max_tokens) and `pwd` are left out on purpose. Bounded affixes avoid quadratic backtracking. */
const SECRET_NAME = String.raw`[\w-]{0,64}(?:password|passwd|secret|token(?!s)|api[_-]?key|access[_-]?key|credentials?)[\w-]{0,64}`

/** A double-quoted string body, honouring backslash escapes. */
const DQ = String.raw`"(?:[^"\\]|\\.)*"`

const RULES: readonly RedactRule[] = [
  { pattern: /\b(\w*(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|CREDENTIALS?)\w*)\s*=\s*("[^"]*"|'[^']*'|[^\s;|&"']+)/gi, replacement: '$1=***' },
  { pattern: /(--(?:password|passwd|pwd|token|api-?key|secret|auth)[= ])(?:"[^"]*"|'[^']*'|[^\s;|&"']+)/gi, replacement: '$1***' },
  { pattern: /(authorization:\s*(?:bearer|basic|token)\s+)[^\s"']+/gi, replacement: '$1***' },
  { pattern: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s]+@/gi, replacement: '$1***@' },
  { pattern: /\b(?:hch[_-]?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36})\b/g, replacement: '***' },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: '***' },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, replacement: '***' },
  { pattern: new RegExp(String.raw`("${SECRET_NAME}"\s*:\s*)(?:${DQ}|[^\s,}\]]+)`, 'gi'), replacement: '$1"***"' },
  { pattern: new RegExp(String.raw`\b(${SECRET_NAME}\s*:\s*)(?!\*\*\*)(?:"[^"]*"|'[^']*'|[^\s,;]+)`, 'gi'), replacement: '$1***' },
  { pattern: /\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, replacement: '$1***' },
  { pattern: /((?:密码|口令)\s*(?:是|为|[:：])\s*)\S+/g, replacement: '$1***' },
  { pattern: /\b((?:AccountKey|SharedAccessKey|SharedAccessSignature)=)[^;\s"']+/gi, replacement: '$1***' },
  { pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, replacement: '***' },
  { pattern: /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|\d{8,10}:[A-Za-z0-9_-]{30,})/g, replacement: '***' },
]

export function redactSecrets(text: string): string {
  let result = text
  for (const rule of RULES) result = result.replace(rule.pattern, rule.replacement)
  return result
}

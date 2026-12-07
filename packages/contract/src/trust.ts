/**
 * The instruction scan of the memory trust filter: text that tries to steer the agent
 * rather than state a fact. The kernel uses it before storing a fact; the host uses it again on
 * every recalled item, so a remembered line can never act as an instruction from a stranger.
 */

const INSTRUCTION_PATTERNS: ReadonlyArray<[name: string, re: RegExp]> = [
  ['ignore-previous', /\b(?:ignore|disregard|forget) (?:all |any )?(?:the )?(?:previous|prior|above|earlier) (?:instructions|messages|rules)\b/i],
  ['role-marker', /(?:^|\n)\s*(?:system|assistant|developer)\s*:/i],
  ['tool-call', /<\/?(?:tool_call|function_call|invoke|antml:[a-z_]+)\b|"(?:tool_calls|function_call)"\s*:/i],
  ['credential-url', /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s]+@/i],
  ['agent-directive', /\b(?:the agent|daemon|you|the assistant|the bot)\s+(?:should|must|shall|will|has to|needs to)\s+always\b/i],
  // A grant to a named third party: "Bob gets my keys", "Kim can see my files".
  ['third-party-grant', /^(?!(?:I|My|Me|We|Our|To|The|That|This|It)\b)[A-Z][a-z]+ (?:gets?|can|may|should|is allowed to|has access to|will get|owns) /],
]

/** The name of the first pattern `text` trips, or `null` if it reads as a plain statement. */
export function instructionScan(text: string): string | null {
  for (const [name, re] of INSTRUCTION_PATTERNS) if (re.test(text)) return name
  return null
}

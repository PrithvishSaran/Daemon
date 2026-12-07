import type { ConversationKind, GatewayPolicy, GateResult, SenderClass } from '@daemon/contract'

/**
 * The gate: a lookup table over who sent it, whether it addressed the agent, and
 * whether the Thread has live work. It never reads message text, so no message can talk its way
 * past it. Row 12 (routines) never reaches it: the clock opens a routine's standing-order Ticket
 * directly.
 */

export interface GateInput {
  readonly senderClass: SenderClass
  readonly addressed: boolean
  readonly conversationKind: ConversationKind
  readonly liveTicket: boolean
  /** Kill switch: everything is held except owner commands. */
  readonly paused: boolean
  readonly isCommand: boolean
  /** The webhook hook that delivered it (row 13), or null. */
  readonly webhook: string | null
}

export interface GateDecision {
  readonly result: GateResult
  /** The gate row that decided it; 0 is the kill switch. */
  readonly row: number
}

export function gate(input: GateInput, policy: GatewayPolicy['gate']): GateDecision {
  const { senderClass, addressed, liveTicket } = input
  if (input.paused && !(senderClass === 'owner' && input.isCommand)) return { result: 'hold', row: 0 }
  if (senderClass === 'blocked') return { result: 'drop', row: 1 }
  if (input.webhook !== null) return { result: policy.webhooks[input.webhook] ?? 'inferred', row: 13 }
  switch (senderClass) {
    case 'owner':
    case 'trusted':
      if (addressed) return { result: 'explicit', row: liveTicket ? 3 : 2 }
      return liveTicket ? { result: 'follow-up', row: 4 } : { result: policy.ownerNotAddressed, row: 5 }
    case 'known':
      if (liveTicket) return { result: 'follow-up', row: 6 }
      // Seen in a server first, then writing directly: the same pairing offer as an unknown account,
      // or an account first met in a group could never ask for access (nor its owner claim it).
      return addressed && input.conversationKind === 'dm' ? { result: 'pair', row: 10 } : { result: policy.knownNoTicket, row: 7 }
    case 'bot-listed':
      return { result: 'inferred', row: 8 }
    case 'bot':
      return { result: 'drop', row: 9 }
    case 'unknown':
      return addressed && input.conversationKind === 'dm' ? { result: 'pair', row: 10 } : { result: 'ignore', row: 11 }
  }
}

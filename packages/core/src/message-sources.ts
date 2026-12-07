/**
 * Origin labels for messages daemon puts into dsh sessions. dsh's
 * `MessageSourceMap` is merge-extensible: each producer declares its own kind, and the rest of dsh
 * falls through unknown kinds. The owner's own Desk messages keep `kind: 'user'`.
 */

/** Trust classes of a Person. */
export type PersonClass = 'owner' | 'trusted' | 'known' | 'bot' | 'unknown'

export interface GatewayMessageSource {
  readonly kind: 'gateway'
  readonly platform: string
  readonly personId: string
  readonly trust: PersonClass
  readonly envelopeId: string
  readonly form: 'message' | 'follow-up' | 'notice'
}

export interface RelayMessageSource {
  readonly kind: 'relay'
  readonly ticketId: string
  readonly leg: number
  readonly form: 'ritual' | 'restart' | 'notice'
}

export interface MemoryMessageSource {
  readonly kind: 'memory'
  readonly provider: 'honcho' | 'local'
  readonly itemIds: readonly string[]
  readonly form: 'notice'
}

/** A batch of candidate cards the kernel built for the Router; the messages inside are quoted data. */
export interface RouterMessageSource {
  readonly kind: 'router'
  readonly triggerIds: readonly string[]
  readonly form: 'candidates'
}

export interface LearnerMessageSource {
  readonly kind: 'learner'
  readonly form: 'notice'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    gateway: GatewayMessageSource
    relay: RelayMessageSource
    memory: MemoryMessageSource
    router: RouterMessageSource
    learner: LearnerMessageSource
  }
}

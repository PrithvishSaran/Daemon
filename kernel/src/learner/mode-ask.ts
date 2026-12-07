import type { DatabaseSync } from 'node:sqlite'
import { LEARNING_MODES, learningModeLine, type OutboxDraft, type Policy } from '@daemon/contract'
import type { Ledger } from '../ledger.ts'
import type { PolicyStore } from '../policy/store.ts'

/**
 * Asks the owner once how daemon should learn at night (`learner.mode`), with a button per mode.
 * Nightly learning spends the allowance on its own, so it stays off until the owner picks one.
 * A press is the owner's own change: it is stored at once as a new Policy revision.
 */

const ASKED = 'learning_mode_asked'
const SETTLE_MS = 24 * 3_600_000
const CHOICES = ['low', 'efficient', 'high', 'custom', 'off'] as const
type Choice = typeof CHOICES[number]

export class LearningModeAsk {
  private readonly deps: {
    db: DatabaseSync, ledger: Ledger, policy: PolicyStore, now: () => Date
    send: (draft: OutboxDraft) => { itemId: string }, ownerThread: () => string | null
    apply: (input: { patch: Record<string, unknown>, summary: string, actor: string }) => { text: string }
  }

  constructor(deps: LearningModeAsk['deps']) {
    this.deps = deps
  }

  /**
   * Sends the question once, while nightly learning is off, when the owner's chat is a day old: a new
   * install is not asked about spending before the owner has used it.
   */
  tick(): void {
    if (this.deps.policy.current().policy.learner.enabled) return
    if (this.deps.db.prepare('SELECT 1 FROM kernel_state WHERE key = ?').get(ASKED)) return
    const threadId = this.deps.ownerThread()
    if (threadId === null) return
    const since = this.deps.db.prepare('SELECT created_at FROM threads WHERE thread_id = ?').get(threadId)?.created_at
    if (since === undefined || this.deps.now().getTime() - Date.parse(String(since)) < SETTLE_MS) return
    this.ask(threadId)
  }

  /** The question card; also sent again when the owner asks to choose. */
  ask(threadId: string): void {
    this.deps.send({ threadId, purpose: 'question', text: questionText(), idempotencyKey: `learning-mode:${this.deps.now().toISOString().slice(0, 10)}`, buttons: CHOICES.map(c => ({ id: `lm:${c}`, label: label(c) })) })
    this.deps.db.prepare('INSERT INTO kernel_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(ASKED, this.deps.now().toISOString())
    this.deps.ledger.append({ kind: 'learn.mode-asked', actor: 'kernel', subject: threadId })
  }

  /** A mode button (`lm:<choice>`); null when the press is not about the learning mode. */
  press(args: string, senderClass: string, actor: string): string | 'ignored' | null {
    const m = /^lm:([a-z]+)$/.exec(args)
    if (!m || !(CHOICES as readonly string[]).includes(m[1]!)) return null
    const choice = m[1] as Choice
    if (senderClass !== 'owner') {
      this.deps.ledger.append({ kind: 'learn.mode-refused', actor, subject: choice, data: { reason: 'not the owner' } })
      return 'ignored'
    }
    const patch = choice === 'off' ? { learner: { enabled: false } } : { learner: { enabled: true, mode: choice } }
    let applied: string
    try {
      applied = this.deps.apply({ patch, summary: `learning ${choice}`, actor: 'owner-button' }).text
    } catch (error) {
      applied = error instanceof Error ? error.message : String(error)
    }
    const policy = this.deps.policy.current().policy
    return [applied, after(choice, policy)].join('\n')
  }
}

function label(choice: Choice): string {
  if (choice === 'off') return 'Off'
  if (choice === 'custom') return 'Custom'
  return LEARNING_MODES[choice].label
}

function questionText(): string {
  return [
    'How should daemon learn at night? It replays its own work and keeps only lessons that prove better. That spends your allowance, so it stays off until you pick:',
    '- Low usage: up to 0.5 weekly-% a day',
    '- Efficient (recommended): up to 1.5 a day, strongest lessons first',
    '- High learning: up to 4 a day, more lessons, 5 seeds',
    '- Custom: your own limits; tell me or use Settings > Daemon',
    '- Off',
  ].join('\n')
}

function after(choice: Choice, policy: Policy): string {
  if (choice === 'off') return 'Nightly learning is off. Ask me to turn it on any time.'
  return `Nightly learning is on at ${policy.learner.consolidateAt}: ${learningModeLine(policy)}.${choice === 'custom' ? ' Tell me the numbers to change, for example "learning budget 2% a day, 5 seeds".' : ''}`
}

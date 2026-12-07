import type { DatabaseSync } from 'node:sqlite'
import type { QuestionAsk, QuestionStatus } from '@daemon/contract'
import { transaction } from '../db/open-writer.ts'
import { uuidv7 } from '../ids.ts'
import type { Ledger } from '../ledger.ts'

/**
 * Questions put to a person in chat on behalf of a host answerer. The kernel owns the
 * whole life of a question: it posts the buttons, accepts an answer only from the Person allowed to
 * give it, and expires it on time, so a host that dies mid-question cannot leave it open forever.
 */

/** Button ids are `q:<questionId>:<option>`; adapters echo them back as the `button` command. */
export function buttonId(questionId: string, optionId: string): string {
  return `q:${questionId}:${optionId}`
}

export type ButtonResult = 'answered' | 'not-a-question' | 'not-allowed' | 'closed'

export class Questions {
  private readonly db: DatabaseSync
  private readonly ledger: Ledger
  private readonly now: () => Date
  private readonly answeredListeners: Array<(questionId: string) => void> = []

  constructor(db: DatabaseSync, ledger: Ledger, now: () => Date = () => new Date()) {
    this.db = db
    this.ledger = ledger
    this.now = now
  }

  /** Records a question; the caller sends `text` with the returned buttons in the same transaction. */
  open(ask: QuestionAsk & { threadId: string }, answererPersonId: string): { questionId: string, buttons: Array<{ id: string, label: string }> } {
    const questionId = uuidv7(this.now().getTime()).replaceAll('-', '').slice(-16)
    const now = this.now()
    this.db.prepare(`
      INSERT INTO questions (question_id, kind, thread_id, answerer_person_id, text, options, allow_text, state, asked_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
    `).run(questionId, ask.kind, ask.threadId, answererPersonId, ask.text, JSON.stringify(ask.options), ask.allowText ? 1 : 0,
      now.toISOString(), new Date(now.getTime() + ask.timeoutSeconds * 1000).toISOString())
    this.ledger.append({ kind: 'question.asked', actor: 'host', subject: questionId, data: { kind: ask.kind, threadId: ask.threadId } })
    return { questionId, buttons: ask.options.map(o => ({ id: buttonId(questionId, o.id), label: o.label })) }
  }

  /** Called inside the answering transaction (a Ticket question resumes its Ticket). */
  onAnswered(listener: (questionId: string) => void): void {
    this.answeredListeners.push(listener)
  }

  linkOutboxItem(questionId: string, itemId: string): void {
    this.db.prepare('UPDATE questions SET outbox_item_id = ? WHERE question_id = ?').run(itemId, questionId)
  }

  /** Current state; an open question past its time expires here, so a poll never sees a stale `open`. */
  status(questionId: string): QuestionStatus {
    this.expireDue()
    const row = this.db.prepare('SELECT state, answer_option, answer_text FROM questions WHERE question_id = ?').get(questionId)
    if (!row) throw Object.assign(new Error(`no question ${questionId}`), { code: 'no-question' })
    return {
      state: row.state as QuestionStatus['state'],
      option: row.answer_option === null ? null : String(row.answer_option),
      text: row.answer_text === null ? null : String(row.answer_text),
    }
  }

  cancel(questionId: string): void {
    this.close(questionId, 'cancelled', null, null, 'host')
  }

  /** A button press. Only the question's answerer can answer it, and only while it is open. */
  pressButton(buttonArgs: string, personId: string | null, accountId: string): ButtonResult {
    const m = /^q:([0-9a-f]{16}):([a-z0-9-]{1,32})$/.exec(buttonArgs)
    if (!m) return 'not-a-question'
    return transaction(this.db, () => {
      this.expireDue()
      const row = this.db.prepare('SELECT answerer_person_id, state, options FROM questions WHERE question_id = ?').get(m[1]!)
      if (!row) return 'not-a-question'
      if (row.answerer_person_id !== personId) {
        this.ledger.append({ kind: 'question.refused', actor: accountId, subject: m[1]!, data: { reason: 'not the answerer' } })
        return 'not-allowed'
      }
      if (row.state !== 'open') return 'closed'
      const options = JSON.parse(String(row.options)) as Array<{ id: string }>
      if (!options.some(o => o.id === m[2])) return 'not-a-question'
      this.close(m[1]!, 'answered', m[2]!, null, accountId)
      return 'answered'
    })
  }

  /**
   * A plain message from a Person with an open free-text question on this Thread answers the oldest
   * such question. Returns whether the message was taken as an answer.
   */
  answerWithText(threadId: string, personId: string | null, accountId: string, text: string): boolean {
    if (personId === null || text.trim() === '') return false
    return transaction(this.db, () => {
      this.expireDue()
      const row = this.db.prepare(`
        SELECT question_id FROM questions
        WHERE thread_id = ? AND answerer_person_id = ? AND state = 'open' AND allow_text = 1
        ORDER BY asked_at LIMIT 1
      `).get(threadId, personId)
      if (!row) return false
      this.close(String(row.question_id), 'answered', null, text, accountId)
      return true
    })
  }

  /** Open questions, for `/status`. */
  openCount(): number {
    this.expireDue()
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM questions WHERE state = 'open'").get() as { n: number }).n)
  }

  expireDue(): void {
    const now = this.now().toISOString()
    const due = this.db.prepare("SELECT question_id FROM questions WHERE state = 'open' AND expires_at <= ?").all(now)
    for (const row of due) this.close(String(row.question_id), 'expired', null, null, 'kernel')
  }

  private close(questionId: string, state: 'answered' | 'expired' | 'cancelled', option: string | null, text: string | null, by: string): void {
    const changed = this.db.prepare(`
      UPDATE questions SET state = ?, answer_option = ?, answer_text = ?, answered_by = ?, closed_at = ?
      WHERE question_id = ? AND state = 'open'
    `).run(state, option, text, state === 'answered' ? by : null, this.now().toISOString(), questionId).changes
    if (changed !== 1) return
    this.ledger.append({ kind: `question.${state}`, actor: by, subject: questionId })
    if (state === 'answered') for (const listener of this.answeredListeners) listener(questionId)
  }
}

import type { DatabaseSync } from 'node:sqlite'
import type { PanelTrace } from '@daemon/contract'

/**
 * "What happened to this one item?". The query is a Ticket id (or its first 8+
 * characters), a Trigger, Envelope, platform message, outbox item or question id, a Person's name,
 * a routine id or a Thread id (those list their recent Tickets to search next). The trace is the chain
 * message → gate → Ticket and Mandate → legs → reports → campaign baton and checks → outbox → ledger,
 * oldest first: the Ticket timeline.
 */

type Row = Record<string, unknown>
type Step = PanelTrace['steps'][number]

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const clip = (v: unknown, n = 160) => { const s = str(v).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s }

export function panelTrace(db: DatabaseSync, query: string): PanelTrace {
  const q = query.trim()
  const one = (sql: string, ...params: string[]) => db.prepare(sql).get(...params) as Row | undefined

  const ticket = one('SELECT ticket_id FROM tickets WHERE ticket_id = ?', q)
    ?? (q.length >= 8 ? one('SELECT ticket_id FROM tickets WHERE ticket_id LIKE ? ORDER BY created_at DESC LIMIT 1', `${q}%`) : undefined)
  if (ticket) return traceTicket(db, str(ticket.ticket_id))

  const envelope = one(`
    SELECT e.envelope_id FROM envelopes e LEFT JOIN triggers t ON t.envelope_id = e.envelope_id
    WHERE e.envelope_id = ? OR t.trigger_id = ? OR e.platform_message_id = ? LIMIT 1
  `, q, q, q)
  if (envelope) {
    const fromTrigger = one('SELECT t.ticket_id FROM tickets t JOIN triggers g ON g.trigger_id = t.source_trigger_id WHERE g.envelope_id = ?', str(envelope.envelope_id))
    return fromTrigger ? traceTicket(db, str(fromTrigger.ticket_id)) : traceEnvelope(db, str(envelope.envelope_id))
  }

  const item = one('SELECT ticket_id, reply_to_envelope_id FROM outbox_items WHERE item_id = ?', q)
  if (item?.ticket_id) return traceTicket(db, str(item.ticket_id))
  if (item?.reply_to_envelope_id) return traceEnvelope(db, str(item.reply_to_envelope_id))

  const question = one('SELECT * FROM questions WHERE question_id = ?', q)
  if (question) {
    if (question.ticket_id) return traceTicket(db, str(question.ticket_id))
    return { matched: `Question: ${clip(question.text, 80)}`, steps: questionSteps(question), related: [] }
  }

  const person = one('SELECT person_id, display_name, class FROM persons WHERE person_id = ? OR display_name = ? COLLATE NOCASE LIMIT 1', q, q)
  if (person) {
    return { matched: `${str(person.display_name)} (${str(person.class)})`, steps: [], related: relatedTickets(db, 'requester_id = ? OR deliver_person_id = ?', str(person.person_id), str(person.person_id)) }
  }
  const routine = one('SELECT routine_id, revision, enabled FROM routines WHERE routine_id = ?', q)
  if (routine) {
    return { matched: `Routine ${str(routine.routine_id)} (revision ${str(routine.revision)}${routine.enabled === 1 ? '' : ', not loaded'})`, steps: [], related: relatedTickets(db, "requester_kind = 'routine' AND requester_id = ?", str(routine.routine_id)) }
  }
  const thread = one('SELECT thread_id, platform, kind, title FROM threads WHERE thread_id = ?', q)
  if (thread) {
    return { matched: `Thread on ${str(thread.platform)} (${str(thread.kind)}${thread.title ? `, ${str(thread.title)}` : ''})`, steps: [], related: relatedTickets(db, 'thread_id = ?', str(thread.thread_id)) }
  }
  return { matched: null, steps: [], related: [] }
}

function relatedTickets(db: DatabaseSync, where: string, ...params: string[]): PanelTrace['related'] {
  return db.prepare(`SELECT ticket_id, title FROM tickets WHERE ${where} ORDER BY created_at DESC LIMIT 20`).all(...params)
    .map(r => ({ ref: str(r.ticket_id), title: str(r.title) }))
}

function envelopeSteps(db: DatabaseSync, envelopeId: string): Step[] {
  const e = db.prepare(`
    SELECT e.*, COALESCE(p.display_name, a.display_name, a.platform_user_id) AS sender, g.trigger_id, g.sender_class, g.gate_result, g.gate_row, g.policy_revision,
      g.decided_at, g.claimed_at, g.delivered_at AS trigger_delivered_at
    FROM envelopes e JOIN accounts a ON a.account_id = e.account_id LEFT JOIN persons p ON p.person_id = a.person_id
    LEFT JOIN triggers g ON g.envelope_id = e.envelope_id WHERE e.envelope_id = ?
  `).get(envelopeId) as Row
  const steps: Step[] = [{ at: str(e.received_at), kind: 'message', text: `${str(e.sender)} on ${str(e.platform)}: "${clip(e.text)}"${e.command_name ? ` (/${str(e.command_name)})` : ''}` }]
  if (e.decided_at) {
    steps.push({ at: str(e.decided_at), kind: 'gate', text: `${str(e.sender_class)} sender → row ${str(e.gate_row)}: ${str(e.gate_result)} (Policy revision ${str(e.policy_revision)})` })
  }
  if (e.trigger_id) {
    for (const v of db.prepare('SELECT * FROM evals WHERE trigger_id = ? ORDER BY created_at, eval_id').all(str(e.trigger_id)) as Row[]) {
      const rules = (JSON.parse(str(v.rule_ids)) as string[]).join(', ') || 'none'
      const outcome = v.state === 'pending' ? `waiting for the Router (offered ${str(v.attempts)} times)` : v.state === 'discarded' ? `discarded: ${str(v.reason)}`
        : `${str(v.outcome)}${v.title ? ` "${clip(v.title, 80)}"` : ''}${v.reason ? `: ${clip(v.reason, 120)}` : ''}${v.ticket_id ? ` → Ticket ${str(v.ticket_id)}` : ''}`
      steps.push({ at: str(v.decided_at ?? v.created_at), kind: 'router', text: `rules ${rules} (Policy revision ${str(v.policy_revision)}): ${outcome}` })
    }
  }
  if (e.claimed_at) steps.push({ at: str(e.claimed_at), kind: 'host', text: 'claimed by the host' })
  if (e.trigger_delivered_at) steps.push({ at: str(e.trigger_delivered_at), kind: 'host', text: 'handled by the host' })
  return steps
}

function outboxSteps(rows: Row[]): Step[] {
  return rows.map(o => ({
    at: str(o.delivered_at ?? o.updated_at),
    kind: 'outbox',
    text: `${str(o.purpose)} (${str(o.severity)}) ${o.folded_into ? 'folded into a digest' : str(o.state)}${o.last_error ? ` (${clip(o.last_error, 80)})` : ''}: "${clip(o.text, 120)}"`,
  }))
}

function ledgerSteps(db: DatabaseSync, subjects: string[]): Step[] {
  if (subjects.length === 0) return []
  return db.prepare(`SELECT at, kind, actor, data FROM ledger WHERE subject IN (${subjects.map(() => '?').join(', ')}) ORDER BY seq`).all(...subjects)
    .map(l => ({ at: str(l.at), kind: 'ledger', text: `${str(l.kind)} by ${str(l.actor)}${l.data ? ` ${clip(l.data, 120)}` : ''}` }))
}

function questionSteps(q: Row): Step[] {
  const steps: Step[] = [{ at: str(q.asked_at), kind: 'question', text: `${str(q.kind)}: "${clip(q.text)}"` }]
  if (q.closed_at) steps.push({ at: str(q.closed_at), kind: 'question', text: `${str(q.state)}${q.answer_option ? `: ${str(q.answer_option)}` : ''}${q.answer_text ? ` "${clip(q.answer_text, 80)}"` : ''}` })
  return steps
}

function traceEnvelope(db: DatabaseSync, envelopeId: string): PanelTrace {
  const steps = envelopeSteps(db, envelopeId)
  const trigger = db.prepare('SELECT trigger_id FROM triggers WHERE envelope_id = ?').get(envelopeId)
  steps.push(...outboxSteps(db.prepare(`
    SELECT o.*, r.delivered_at FROM outbox_items o LEFT JOIN delivery_receipts r ON r.item_id = o.item_id WHERE o.reply_to_envelope_id = ? ORDER BY o.seq
  `).all(envelopeId)))
  steps.push(...ledgerSteps(db, [envelopeId, ...trigger ? [str(trigger.trigger_id)] : []]))
  return { matched: `Message: ${steps[0]!.text.slice(0, 100)}`, steps: byTime(steps), related: [] }
}

function traceTicket(db: DatabaseSync, ticketId: string): PanelTrace {
  const t = db.prepare('SELECT t.*, m.strength, m.policy_revision, m.routine_id, m.routine_revision, m.scope, m.granted_at FROM tickets t JOIN mandates m ON m.ticket_id = t.ticket_id WHERE t.ticket_id = ?').get(ticketId) as Row
  const steps: Step[] = []
  if (t.source_trigger_id) {
    const envelope = db.prepare('SELECT envelope_id FROM triggers WHERE trigger_id = ?').get(str(t.source_trigger_id))
    if (envelope) steps.push(...envelopeSteps(db, str(envelope.envelope_id)))
  }
  const requester = t.requester_kind === 'person' ? db.prepare('SELECT display_name FROM persons WHERE person_id = ?').get(str(t.requester_id)) : undefined
  const origin = t.requester_kind === 'routine'
    ? `routine ${str(t.routine_id)} revision ${str(t.routine_revision)}`
    : requester ? str(requester.display_name) : `${str(t.requester_kind)} ${str(t.requester_id)}`
  steps.push({ at: str(t.created_at), kind: 'ticket', text: `${str(t.class)} Ticket "${clip(t.title, 80)}" for ${origin}; ${str(t.strength)} Mandate under Policy revision ${str(t.policy_revision)}: ${clip(t.scope, 120)}` })
  for (const c of db.prepare('SELECT text, quote FROM ticket_criteria WHERE ticket_id = ? AND rev = (SELECT MAX(rev) FROM ticket_criteria WHERE ticket_id = ?) ORDER BY idx').all(ticketId, ticketId)) {
    const source = c.quote ? ` (said: "${clip(c.quote, 60)}")` : t.requester_kind === 'routine' ? ' (from the routine file)' : ' (assumed)'
    steps.push({ at: str(t.created_at), kind: 'criterion', text: `${clip(c.text, 100)}${source}` })
  }
  for (const e of db.prepare('SELECT kind, reason, actor, at FROM ticket_events WHERE ticket_id = ? ORDER BY seq').all(ticketId)) {
    steps.push({ at: str(e.at), kind: 'event', text: `${str(e.kind)} by ${str(e.actor)}${e.reason ? `: ${clip(e.reason, 100)}` : ''}` })
  }
  for (const n of db.prepare('SELECT actor, text, at, seen_at FROM book_inbox WHERE entry_id = ? ORDER BY at').all(str(t.entry_id))) {
    steps.push({ at: str(n.at), kind: 'note', text: `inbox note from ${str(n.actor).split(':')[0]}: "${clip(n.text, 120)}"` })
    if (n.seen_at) steps.push({ at: str(n.seen_at), kind: 'note', text: `a leg acknowledged the note "${clip(n.text, 60)}"` })
  }
  for (const l of db.prepare('SELECT number, session_id, started_at, ended_at FROM legs WHERE ticket_id = ? ORDER BY number').all(ticketId)) {
    steps.push({ at: str(l.started_at), kind: 'leg', text: `leg ${str(l.number)} started (session ${str(l.session_id)})` })
  }
  for (const r of db.prepare('SELECT r.*, l.number FROM leg_reports r JOIN legs l ON l.leg_id = r.leg_id WHERE r.ticket_id = ? ORDER BY r.rowid').all(ticketId)) {
    const unreadable = JSON.parse(str(r.unreadable) || '[]') as string[]
    steps.push({ at: str(r.at), kind: 'report', text: `leg ${str(r.number)} ended ${str(r.status)} after ${str(r.rounds)} round(s): ${clip(r.summary, 120)}${unreadable.length > 0 ? `; unreadable: ${unreadable.join(', ')}` : ''}` })
  }
  for (const q of db.prepare('SELECT * FROM questions WHERE ticket_id = ? ORDER BY asked_at').all(ticketId)) steps.push(...questionSteps(q))
  steps.push(...batonSteps(db, ticketId))
  const checks = db.prepare('SELECT * FROM checks WHERE ticket_id = ? ORDER BY opened_at').all(ticketId)
  steps.push(...checks.flatMap(checkSteps))
  steps.push(...outboxSteps(db.prepare(`
    SELECT o.*, r.delivered_at FROM outbox_items o LEFT JOIN delivery_receipts r ON r.item_id = o.item_id WHERE o.ticket_id = ? ORDER BY o.seq
  `).all(ticketId)))
  steps.push(...ledgerSteps(db, [ticketId, ...checks.map(c => str(c.check_id))]))
  return { matched: `Ticket ${ticketId.slice(0, 8)}… "${clip(t.title, 80)}"`, steps: byTime(steps), related: [] }
}

/** A campaign's baton: contract revisions and sign-off, the task ledger, compactions and the memory flush. */
function batonSteps(db: DatabaseSync, ticketId: string): Step[] {
  const steps: Step[] = []
  for (const c of db.prepare('SELECT rev, contract, sha256, proposed_leg, proposed_at, signed_at, signed_by FROM baton_contracts WHERE ticket_id = ? ORDER BY rev').all(ticketId)) {
    const ids = (JSON.parse(str(c.contract)) as { criteria: Array<{ id: string }> }).criteria.map(k => k.id)
    steps.push({ at: str(c.proposed_at), kind: 'contract', text: `leg ${str(c.proposed_leg)} proposed contract revision ${str(c.rev)}: ${ids.join(', ')}` })
    if (c.signed_at) steps.push({ at: str(c.signed_at), kind: 'contract', text: `contract revision ${str(c.rev)} signed by ${str(c.signed_by)} (sha256 ${str(c.sha256).slice(0, 12)}…)` })
  }
  for (const t of db.prepare('SELECT task_id, title, priority, passes, evidence, checked_by, checked_at, source, added_leg, added_at FROM baton_tasks WHERE ticket_id = ? ORDER BY added_at, task_id').all(ticketId)) {
    const evidence = JSON.parse(str(t.evidence)) as string[]
    steps.push({ at: str(t.added_at), kind: 'task', text: `${str(t.task_id)} added by the ${str(t.source)} in leg ${str(t.added_leg)} (priority ${str(t.priority)}): "${clip(t.title, 100)}"${evidence.length > 0 ? `; evidence: ${clip(evidence.join(' / '), 100)}` : ''}` })
    if (t.passes === 1) steps.push({ at: str(t.checked_at), kind: 'task', text: `${str(t.task_id)} passes (${str(t.checked_by)})` })
  }
  for (const k of db.prepare('SELECT leg, at FROM baton_compactions WHERE ticket_id = ? ORDER BY seq').all(ticketId)) {
    steps.push({ at: str(k.at), kind: 'context', text: `leg ${str(k.leg)} compacted its context` })
  }
  const flush = db.prepare('SELECT leg, text, at FROM baton_flushes WHERE ticket_id = ?').get(ticketId)
  if (flush) steps.push({ at: str(flush.at), kind: 'context', text: `leg ${str(flush.leg)} flushed memory: "${clip(flush.text, 120)}"` })
  return steps
}

/** A check: opened after a leg, run by the relay, decided by code; failures named per criterion. */
function checkSteps(c: Row): Step[] {
  const what = `${str(c.kind) === 'signoff' ? 'sign-off' : 'verdict'} check of contract revision ${str(c.contract_rev)}`
  const steps: Step[] = [{ at: str(c.opened_at), kind: 'check', text: `${what} opened after leg ${str(c.after_leg)}` }]
  if (c.started_at) steps.push({ at: str(c.started_at), kind: 'check', text: `${what} started` })
  if (c.ended_at) {
    const report = (c.report ? JSON.parse(str(c.report)) : {}) as { error?: string, code?: unknown[], judgement?: { criteria: Array<{ criterion: string, result: string, reason: string }> } }
    const failed = (report.judgement?.criteria ?? []).filter(j => j.result === 'fail').map(j => `${j.criterion}: ${j.reason}`)
    const detail = report.error ? `: ${clip(report.error, 120)}` : failed.length > 0 ? `: ${clip(failed.join('; '), 160)}` : ''
    const code = report.code?.length ? `, ${report.code.length} code run(s)` : ''
    steps.push({ at: str(c.ended_at), kind: 'check', text: `${what}: ${str(c.result)}${c.head ? ` at ${str(c.head).slice(0, 8)}` : ''}${code}${c.audit === 1 ? ', spot audit' : ''}${detail}` })
  }
  return steps
}

/** Stable sort by time: steps at the same instant keep their causal order. */
function byTime(steps: Step[]): Step[] {
  return steps.map((s, i) => ({ s, i })).sort((a, b) => a.s.at.localeCompare(b.s.at) || a.i - b.i).map(x => x.s)
}

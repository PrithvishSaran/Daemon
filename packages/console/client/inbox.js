// Inbox: what waits on the owner, most urgent first. daemon's question and approval cards with their own
// buttons (a press goes to the owner's web chat, where daemon answers), app chats waiting on an answer,
// problems (failing checks, failed work, health), then anything else waiting (parked work, pairings).
// A section with nothing in it is left out rather than shown empty.
const NEED_TONE = { question: 'info', approval: 'warning', parked: 'warning', failed: 'danger', pairing: 'info', incident: 'danger' }
const NEED_LABEL = { incident: 'failing check', failed: 'failed work', parked: 'parked', pairing: 'pairing' }
/** Where the owner deals with a need of each kind: the page that holds it. */
const NEED_PAGE = { incident: ['daemon-automations', 'Automations'], failed: ['daemon-runs', 'Runs'], parked: ['daemon-runs', 'Runs'] }
const PROBLEM_KINDS = new Set(['incident', 'failed'])

function Card({ card, onDone }) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const press = async (b) => {
    setBusy(b.id); setError('')
    try { await api('press', { method: 'POST', body: JSON.stringify({ button: b.id }) }); onDone('Pressed "' + b.label + '". daemon answers in your web chat.') } catch (err) { setError(err.message); setBusy('') }
  }
  return h('div', { className: 'dmp-row dmp-rise' }, h('div', { className: 'dmp-row-main', style: { gap: 6 } },
    h('div', { className: 'dmp-row-title' }, h(Tag, { tone: card.purpose === 'question' ? 'info' : 'warning' }, card.purpose === 'question' ? 'question' : 'decision'), h('span', { className: 'dmp-meta' }, THREAD(card.threadId) + ' · ' + ago(card.at))),
    h('p', { className: 'dmp-text' }, card.text),
    h('div', { className: 'dmp-acts' }, card.buttons.map((b, i) => h(Button, { key: b.id, variant: i === 0 ? 'primary' : 'outline', size: 'sm', disabled: busy !== '', onClick: () => void press(b) }, busy === b.id ? 'Sending' : b.label))),
    error ? h('p', { className: 'dmp-msg err', role: 'alert' }, error) : null))
}

/** Something waiting that is not a card: what it is, since when, why, and the page that deals with it. */
function NeedRow({ need }) {
  const go = NEED_PAGE[need.kind]
  // The tag already says parked or failed; the kernel's detail repeats it.
  const detail = need.detail.replace(/^(parked|failed): /, '')
  return h('div', { className: 'dmp-row dmp-rise' },
    h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: PROBLEM_KINDS.has(need.kind) ? 'error' : 'warning', size: 8 })),
    h('div', { className: 'dmp-row-main' },
      h('div', { className: 'dmp-row-title' }, h('span', null, need.title), h(Tag, { tone: NEED_TONE[need.kind] || 'neutral' }, NEED_LABEL[need.kind] || need.kind)),
      h('span', { className: 'dmp-row-meta dmp-clamp', title: need.detail }, detail),
      h('span', { className: 'dmp-meta' }, 'since ' + ago(need.since))),
    go ? h('span', { className: 'dmp-row-side' }, h(Button, { variant: 'outline', size: 'sm', onClick: () => openPage(go[0]) }, 'Open ' + go[1])) : null)
}

function HealthRow({ problem }) {
  return h('div', { className: 'dmp-row dmp-rise' },
    h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: 'error', size: 8 })),
    h('div', { className: 'dmp-row-main' },
      h('div', { className: 'dmp-row-title' }, h('span', null, problem.text), h(Tag, { tone: 'danger' }, 'health')),
      h('span', { className: 'dmp-row-meta' }, problem.kind)))
}

function InboxPage() {
  const { data: board, error, reload } = usePoll('board', 5000)
  const chats = useChats()
  const [note, setNote] = useState('')
  if (!board) return h(Skeleton, { title: 'Inbox', error })
  const { health, paused } = board.inbox
  const { cards, others } = waiting(board)
  const asking = chats.filter(c => c.asks > 0)
  const problems = others.filter(n => PROBLEM_KINDS.has(n.kind))
  const rest = others.filter(n => !PROBLEM_KINDS.has(n.kind))
  const problemCount = problems.length + health.length
  const sub = [
    cards.length ? plural(cards.length, 'answer') + ' needed' : null,
    asking.length ? plural(asking.length, 'chat') + ' asking' : null,
    problemCount ? plural(problemCount, 'problem') : null,
    rest.length ? rest.length + ' also waiting' : null,
  ].filter(Boolean).join(' · ')
  const empty = !cards.length && !asking.length && !problemCount && !rest.length
  return h(Page, { title: 'Inbox', sub: empty ? 'Nothing waits on you.' : sub, at: board.at, onRefresh: () => void reload() },
    paused ? h('div', { className: 'dmp-banner', role: 'status' }, 'daemon is paused: nothing is sent until you resume it (/resume in chat).') : null,
    note ? h('p', { className: 'dmp-msg', role: 'status' }, note) : null,
    empty ? h(AllClear, { title: 'Nothing waits on you' }, 'Questions, approvals and proposals from daemon and your chats land here. No checks are failing and everything is healthy.') : null,
    cards.length ? h(Panel, { title: 'Needs your answer', count: cards.length },
      h('div', { className: 'dmp-rows' }, cards.map(c => h(Card, { key: c.itemId, card: c, onDone: (t) => { setNote(t); void reload() } })))) : null,
    asking.length ? h(Panel, { title: 'Chats asking you', count: asking.length },
      h('div', { className: 'dmp-rows' }, asking.map(c => h(ChatRow, { key: c.id, chat: c })))) : null,
    problemCount ? h(Panel, { title: 'Problems', count: problemCount, hint: 'A failing check stays here until it passes again; failed work stays for a week.' },
      h('div', { className: 'dmp-rows' }, health.map((p, i) => h(HealthRow, { key: 'h' + i, problem: p })), problems.map(n => h(NeedRow, { key: n.kind + n.ref, need: n })))) : null,
    rest.length ? h(Panel, { title: 'Also waiting', count: rest.length },
      h('div', { className: 'dmp-rows' }, rest.map(n => h(NeedRow, { key: n.kind + n.ref, need: n })))) : null,
    !empty && !problemCount ? h('p', { className: 'dmp-meta', role: 'status' }, h(StateDot, { state: 'done', size: 8 }), ' No checks are failing and everything is healthy.') : null)
}

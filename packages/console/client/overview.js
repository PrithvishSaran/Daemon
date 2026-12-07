// Overview: the page the owner opens to see everything at once. What is working right now (the app's
// chats and daemon's background work), the goals chats are pursuing, what waits on the owner, and how
// much model use all of it costs.
const RECENT_CHATS = 5
const TOKEN_ROWS = 6
const FEED_ROWS = 8
const NEED_ROWS = 4

/** Background work as a row: what it is, where it runs, and the worker's latest words. */
function WorkRow({ run }) {
  const last = run.progress.length ? run.progress[run.progress.length - 1].text : run.lastReport ? run.lastReport.summary : null
  const dot = STAGE_DOT[run.stage] || 'idle'
  return h('div', { className: 'dmp-row dmp-rise' },
    h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: dot, size: dot === 'ongoing' ? 12 : 8 })),
    h('span', { className: 'dmp-row-main' },
      h('span', { className: 'dmp-row-title' }, h('span', null, run.title), h(Tag, { tone: STAGE_TONE[run.stage] || 'neutral' }, run.stage)),
      h('span', { className: 'dmp-row-meta' }, ['background work', run.site === 'this server' ? null : 'on ' + run.site, run.leg ? 'leg ' + run.leg.number : null, 'asked ' + ago(run.createdAt)].filter(Boolean).join(' · ')),
      last ? h('span', { className: 'dmp-row-meta dmp-clamp' }, last) : null))
}

function lastReport(recent) {
  const report = recent.map(r => r.lastReport).find(Boolean)
  return report ? 'last result ' + ago(report.at) : 'nothing finished yet'
}

/** What waits on the owner, compact: cards, chats asking, then other needs; the Inbox has the buttons. */
function NeedsPanel({ cards, asking, others, total }) {
  const rows = [
    ...cards.map(c => ({ key: 'c' + c.itemId, dot: 'warning', tag: c.purpose === 'question' ? 'question' : 'decision', tone: c.purpose === 'question' ? 'info' : 'warning', title: c.text, meta: THREAD(c.threadId) + ' · ' + ago(c.at) })),
    ...asking.map(c => ({ key: 'a' + c.id, dot: 'warning', tag: 'asks you', tone: 'warning', title: c.title, meta: 'chat · ' + ago(c.updatedAt), chat: c.id })),
    ...others.map(n => ({ key: 'n' + n.kind + n.ref, dot: n.kind === 'incident' || n.kind === 'failed' ? 'error' : 'warning', tag: NEED_LABEL[n.kind] || n.kind, tone: NEED_TONE[n.kind] || 'neutral', title: n.title, meta: n.detail.replace(/^(parked|failed): /, '') + ' · ' + ago(n.since) })),
  ]
  const shown = rows.slice(0, NEED_ROWS)
  return h(Panel, { title: 'Needs you', count: total, side: h(Button, { variant: 'outline', size: 'sm', onClick: () => openPage('daemon-inbox') }, 'Open Inbox') },
    h('div', { className: 'dmp-rows' }, shown.map(r => h('button', { key: r.key, type: 'button', className: 'dmp-row dmp-rise', onClick: () => r.chat ? openChat(r.chat) : openPage('daemon-inbox'), title: r.chat ? 'Open this chat' : 'Open the Inbox' },
      h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: r.dot, size: 8 })),
      h('span', { className: 'dmp-row-main' },
        h('span', { className: 'dmp-row-title' }, h('span', null, r.title), h(Tag, { tone: r.tone }, r.tag)),
        h('span', { className: 'dmp-row-meta dmp-clamp' }, r.meta))))),
    rows.length > shown.length ? h('p', { className: 'dmp-hint', style: { margin: '8px 0 0' } }, plural(rows.length - shown.length, 'more thing') + ' in the Inbox.') : null)
}

/** Two columns when both have something, one otherwise. */
function Cols({ left, right }) {
  const l = left.filter(Boolean)
  const r = right.filter(Boolean)
  if (!l.length || !r.length) return [...l, ...r]
  return h('div', { className: 'dmp-cols' }, h('div', { className: 'dmp-stack' }, l), h('div', { className: 'dmp-stack' }, r))
}

function OverviewPage() {
  const board = usePoll('board', 5000)
  const runs = usePoll('runs', 6000)
  const chats = useChats()
  if (!board.data || !runs.data) return h(Skeleton, { title: 'Overview', error: board.error || runs.error })
  const { header, usage } = board.data.activity
  const days = lastDays(usage, 14)
  const week = days.slice(-7).reduce((n, d) => n + d.total, 0)
  const used = days.some(d => d.total > 0)
  const working = chats.filter(c => c.running)
  const asking = chats.filter(c => c.asks > 0)
  // Blocked goals first: they are the ones that need the owner.
  const goals = chats.filter(c => c.goal && c.goal.phase !== 'complete').sort((a, b) => (b.goal.phase === 'blocked') - (a.goal.phase === 'blocked'))
  const blocked = goals.filter(c => c.goal.phase === 'blocked').length
  const done = chats.filter(c => c.goal && c.goal.phase === 'complete').slice(0, 3)
  const live = runs.data.live
  const inbox = waiting(board.data)
  const owed = inbox.total + asking.length
  const now = [...asking.filter(c => !c.running), ...working]
  const tokenRows = chats.filter(c => c.usage && c.usage.total > 0).sort((a, b) => b.usage.total - a.usage.total)
  const totalTokens = tokenRows.reduce((n, c) => n + c.usage.total, 0)

  const sub = [
    working.length ? plural(working.length, 'chat') + ' working' : 'No chat is working',
    live.length ? plural(live.length, 'piece') + ' of background work' : null,
    owed ? plural(owed, 'thing') + ' waiting on you' : 'nothing waits on you',
  ].filter(Boolean).join(' · ')

  const activity = now.length || live.length
    ? h(Panel, { key: 'now', title: 'Now', count: now.length + live.length },
      h('div', { className: 'dmp-rows' }, now.map(c => h(ChatRow, { key: c.id, chat: c })), live.map(r => h(WorkRow, { key: r.ticketId, run: r }))))
    : chats.length
      ? h(Panel, { key: 'recent', title: 'Recent chats' }, h('div', { className: 'dmp-rows' }, chats.slice(0, RECENT_CHATS).map(c => h(ChatRow, { key: c.id, chat: c }))))
      : h(AllClear, { key: 'start', title: 'No chats yet', mark: 'idle' }, 'Start one with New Session. In a chat, ', h('b', null, '/goal'), ' followed by what "done" looks like keeps it working, round after round, until it gets there.')

  return h(Page, { title: 'Overview', sub, at: board.data.at, onRefresh: () => { void board.reload(); void runs.reload() } },
    h(Stats, { items: [
      { label: 'Waiting on you', value: String(owed), tone: owed ? 'attention' : undefined, dot: owed ? 'warning' : 'done', note: owed ? [inbox.total ? inbox.total + ' in the Inbox' : null, asking.length ? plural(asking.length, 'chat') + ' asking' : null].filter(Boolean).join(', ') : 'all clear', page: 'daemon-inbox', pageLabel: 'the Inbox' },
      { label: 'Chats working', value: String(working.length), dot: working.length ? 'ongoing' : 'idle', note: plural(chats.length, 'chat') + ' in the app' },
      { label: 'Background work', value: String(live.length), dot: live.some(r => r.stage === 'running' || r.stage === 'checking') ? 'ongoing' : undefined, note: lastReport(runs.data.recent), page: 'daemon-runs', pageLabel: 'Runs' },
      { label: 'Goals', value: String(goals.length), tone: blocked ? 'attention' : undefined, note: blocked ? blocked + ' blocked' : goals.length ? 'pursued with /goal' : 'none set' },
      { label: 'Quota today', value: pct(header.spend.pct), note: pct(week) + ' over 7 days' + (header.spend.capPct === null ? '' : ' · cap ' + header.spend.capPct + '%'), page: 'daemon-activity', pageLabel: 'Activity' },
    ] }),
    Cols({
      left: [owed ? h(NeedsPanel, { key: 'needs', cards: inbox.cards, asking, others: inbox.others, total: owed }) : null, activity],
      right: [goals.length || done.length ? h(Panel, { key: 'goals', title: 'Goals', count: goals.length || undefined }, h('div', { className: 'dmp-rows' }, [...goals, ...done].map(c => h(GoalRow, { key: c.id, chat: c })))) : null],
    }),
    Cols({
      left: [h(Panel, { key: 'use', title: 'daemon\'s model use', hint: used ? 'Share of the weekly quota per day, by who used it: background work, the checker, the Desk that answers chat platforms, memory and learning.' : undefined },
        used ? h(ColumnChart, { days, series: ROLES, format: pct }) : h(Empty, null, 'No model use in the last 14 days. Background work, the checker, the Desk, memory and learning each show here as a share of the weekly quota.'))],
      right: [tokenRows.length ? h(Panel, { key: 'tokens', title: 'Tokens by chat', count: tokens(totalTokens), hint: 'Everything each app chat has sent and received, cached reads included.' },
        h(BarList, { rows: tokenRows.slice(0, TOKEN_ROWS).map(c => ({ key: c.id, label: c.title, value: c.usage.total, title: chatMeta(c), onClick: () => openChat(c.id) })), format: tokens })) : null],
    }),
    h(Panel, { title: 'Latest', side: h(Button, { variant: 'ghost', size: 'sm', onClick: () => openPage('daemon-runs') }, 'All in Runs') },
      runs.data.events.length ? h(Feed, { events: runs.data.events, limit: FEED_ROWS }) : h(Empty, null, 'Nothing recorded yet.')))
}

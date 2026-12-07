// Activity: where the model use went and what work daemon did. daemon's quota per day by who used it,
// the app's chats by tokens, every piece of work with its timeline, and the week's scorecard.
STYLES.push(`
.dmp-work { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.dmp-trace { position: sticky; top: 0; display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
.dmp-trace ol { position: relative; margin: 4px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; }
.dmp-trace ol::before { content: ""; position: absolute; left: 47px; top: 6px; bottom: 6px; width: 1px; background: var(--dsw-alias-border-l3); }
.dmp-trace li { position: relative; display: grid; grid-template-columns: 40px 1fr; gap: 16px; font-size: 12px; line-height: 18px; }
.dmp-trace li::before { content: ""; position: absolute; left: 45px; top: 6px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.dmp-trace time { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
@media (max-width: 1000px) { .dmp-work { grid-template-columns: 1fr; } .dmp-trace { position: static; } }
`)

const WORK_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Active' },
  { value: 'ready', label: 'Done' },
  { value: 'failed', label: 'Failed' },
]
const CHAT_ROWS = 15

function workMatches(filter, t) {
  if (filter === 'all') return true
  if (filter === 'live') return STAGE_DOT[t.stage] === 'ongoing' || STAGE_DOT[t.stage] === 'warning' || t.stage === 'queued'
  if (filter === 'failed') return t.stage === 'failed' || t.stage === 'stopped'
  return t.stage === filter
}

function Trace({ ticket }) {
  const [trace, setTrace] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setTrace(null); setError('')
    api('trace?q=' + encodeURIComponent(ticket.ticketId)).then(t => { if (live) setTrace(t) }, err => { if (live) setError(err.message) })
    return () => { live = false }
  }, [ticket.ticketId])
  return h('aside', { className: 'dmp-trace', 'aria-label': 'Timeline' },
    h('strong', null, ticket.title),
    h('span', { className: 'dmp-meta' }, ticket.class + ' · ' + plural(ticket.legs, 'leg') + ' · ' + ticket.requester + (ticket.reason ? ' · ' + ticket.reason : '')),
    ticket.lastReport ? h('p', { className: 'dmp-text' }, ticket.lastReport.summary) : null,
    error ? h('p', { className: 'dmp-msg err' }, error) : !trace ? h('span', { className: 'dmp-skel', style: { height: 80 } })
      : h('ol', null, trace.steps.map((s, i) => h('li', { key: i }, h('time', { dateTime: s.at, title: s.at }, clock(s.at)), h('span', null, s.text)))))
}

function ChatTable({ chats }) {
  const rows = chats.filter(c => c.usage && c.usage.total > 0).sort((a, b) => b.usage.total - a.usage.total).slice(0, CHAT_ROWS)
  if (rows.length === 0) return h(Empty, null, 'No chat has used the model yet.')
  return h('div', { className: 'dmp-table-wrap' }, h('table', { className: 'dmp-table' },
    h('thead', null, h('tr', null, ['Chat', 'Mode', 'Model', 'New input', 'Cached', 'Output', 'Total', 'Active'].map(c => h('th', { key: c }, c)))),
    h('tbody', null, rows.map(c => h('tr', { key: c.id, className: 'dmp-click', tabIndex: 0, onClick: () => openChat(c.id), onKeyDown: e => { if (e.key === 'Enter') openChat(c.id) } },
      h('td', { style: { maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.running ? h(StateDot, { state: 'ongoing', size: 10 }) : null, c.running ? ' ' : null, c.title),
      h('td', null, c.preset || ''), h('td', null, c.model || ''),
      h('td', null, tokens(c.usage.fresh)), h('td', null, tokens(c.usage.cached)), h('td', null, tokens(c.usage.output)),
      h('td', null, h('b', null, tokens(c.usage.total))), h('td', null, ago(c.updatedAt)))))))
}

function ActivityPage() {
  const { data: board, error, reload } = usePoll('board', 5000)
  const chats = useChats()
  const [open, setOpen] = useState(null)
  const [filter, setFilter] = useState('all')
  if (!board) return h(Skeleton, { title: 'Activity', error })
  const { header, tickets, usage, scorecard } = board.activity
  const days = lastDays(usage, 14)
  const week = days.slice(-7).reduce((n, d) => n + d.total, 0)
  const before = days.slice(0, 7).reduce((n, d) => n + d.total, 0)
  const today = usage.find(u => u.day === days[days.length - 1].key)
  const used = chats.filter(c => c.usage && c.usage.total > 0)
  const shown = tickets.filter(t => workMatches(filter, t))
  const selected = shown.find(t => t.ticketId === open) || null
  return h(Page, { title: 'Activity', sub: 'Model use, chats and work, measured from daemon\'s own records and the app\'s chats.', at: board.at, onRefresh: () => void reload() },
    h(Stats, { items: [
      { label: 'Quota today', value: pct(header.spend.pct), note: plural(today ? today.requests : 0, 'model request') + (header.spend.capPct === null ? '' : ' · cap ' + header.spend.capPct + '%') },
      { label: 'Last 7 days', value: pct(week), note: pct(before) + ' the 7 days before' },
      { label: 'Tokens in app chats', value: tokens(used.reduce((n, c) => n + c.usage.total, 0)), note: plural(used.length, 'chat') },
      { label: 'Messages to people today', value: String(header.attention.total), unit: '/ ' + header.attention.target, note: header.attention.unprompted + ' nobody asked for' },
      { label: 'Messages held', value: String(header.held.held + header.held.digest), note: header.held.digest + ' kept for the digest' },
    ] }),
    h(Panel, { title: 'daemon\'s model use, last 14 days', hint: 'Share of the weekly quota per day. Hover a day for who used it; Table shows every number.' },
      h(ColumnChart, { days, series: ROLES, format: pct, height: 200 })),
    h(Panel, { title: 'App chats by tokens', count: used.length || undefined, hint: 'New input is what the model read fresh; cached is what it re-read from its cache, which costs less.' },
      h(ChatTable, { chats })),
    h(Panel, { title: 'Work', count: tickets.length, side: h(SegmentedControl, { id: 'dmp-work-filter', value: filter, options: WORK_FILTERS, onChange: setFilter, label: 'Show work' }) },
      shown.length ? h('div', { className: 'dmp-work' },
        h('div', { className: 'dmp-rows', role: 'list' }, shown.map(t => h('button', {
          key: t.ticketId, type: 'button', className: 'dmp-row', 'aria-pressed': open === t.ticketId, onClick: () => setOpen(open === t.ticketId ? null : t.ticketId),
        },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: STAGE_DOT[t.stage] || 'idle', size: STAGE_DOT[t.stage] === 'ongoing' ? 12 : 8 })),
        h('span', { className: 'dmp-row-main' },
          h('span', { className: 'dmp-row-title' }, h('span', null, t.title)),
          h('span', { className: 'dmp-row-meta' }, t.stage + ' · ' + t.class + ' · ' + ago(t.createdAt)),
          t.lastReport ? h('span', { className: 'dmp-row-meta dmp-clamp' }, t.lastReport.summary) : null)))),
        selected ? h(Trace, { ticket: selected }) : h('aside', { className: 'dmp-trace' }, h('span', { className: 'dmp-meta' }, 'Pick a piece of work to see its timeline.')))
        : h(Empty, null, tickets.length ? 'Nothing here with this filter.' : 'No work yet.')),
    h(Panel, { title: 'This week' }, h('pre', null, scorecard)))
}

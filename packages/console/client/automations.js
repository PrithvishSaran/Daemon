// Automations: what daemon does on its own. Routines (scheduled work), watches (checks by code that
// cost no model call while nothing changes) and the built-in self-checks, incidents they opened, and
// house rules. Each can be switched off here; new ones are asked for in a chat.
STYLES.push(`
.dmp-ask { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding: 12px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); font-size: 13px; line-height: 20px; }
.dmp-ask > span { flex: 1 1 260px; color: var(--dsw-alias-label-secondary); }
.dmp-watches { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }
.dmp-watch { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); }
.dmp-watch[data-state="failing"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent); }
.dmp-watch-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dmp-watch-head > span:nth-child(2) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
`)

const WATCH_DOT = { ok: 'done', failing: 'error', unknown: 'idle', pending: 'idle' }
const ASK_EXAMPLES = [
  'Every weekday at 7:30, brief me on my day',
  'Tell me when the daemon tests fail',
  'Every Sunday evening, summarise my week',
]

/** "once at <ISO>" from the kernel, in local words. */
function timing(text) {
  const once = /^once at (.+)$/.exec(text)
  const date = once ? new Date(once[1]) : null
  return date && !Number.isNaN(date.getTime()) ? 'once, ' + when(date.toISOString()) : text
}

function RoutineRow({ r, busy, toggle }) {
  return h('div', { className: 'dmp-row' },
    h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: r.state !== 'on' ? 'idle' : r.last && r.last.status === 'failed' ? 'error' : r.last ? 'done' : 'idle', size: 8 })),
    h('div', { className: 'dmp-row-main' },
      h('div', { className: 'dmp-row-title' }, h('span', null, r.title)),
      h('span', { className: 'dmp-row-meta' }, h('span', { className: 'dmp-chip' }, timing(r.timing)), ' ', r.last ? 'last ' + r.last.status + ' ' + ago(r.last.at) : 'not run yet')),
    r.state === 'not loaded' ? null : h('span', { className: 'dmp-row-side' }, h(Switch, { checked: r.state === 'on', disabled: busy, label: r.title, onChange: next => void toggle('routine', r.id, next) })))
}

function WatchCard({ w, busy, toggle }) {
  return h('div', { className: 'dmp-watch dmp-rise', 'data-state': w.on ? w.state : 'off' },
    h('div', { className: 'dmp-watch-head' },
      h(StateDot, { state: w.on ? (WATCH_DOT[w.state] || 'idle') : 'idle', size: 8 }),
      h('span', { title: w.title }, w.title),
      h(Switch, { checked: w.on, disabled: busy, label: w.title, onChange: on => void toggle('watch', w.id, on) })),
    h('span', { className: 'dmp-row-meta' }, (w.on ? w.state : 'off') + ' · ' + w.timing + (w.lastRunAt ? ' · checked ' + ago(w.lastRunAt) : '')),
    w.detail ? h('span', { className: 'dmp-row-meta dmp-clamp', title: w.detail }, w.detail) : null)
}

function AutomationsPage() {
  const { data: board, error, reload } = usePoll('board', 5000)
  const [note, setNote] = useState({ text: '', tone: '' })
  const [busy, setBusy] = useState('')
  const [gone, setGone] = useState(false)
  if (!board) return h(Skeleton, { title: 'Automations', error })
  const { brokenRoutines, watches, incidents, houseRules } = board.automations
  const routines = board.automations.routines.filter(r => r.state !== 'not loaded')
  // Routines whose file is gone (one-off runs that already happened, removed files), folded away.
  const unloaded = board.automations.routines.filter(r => r.state === 'not loaded')
  const toggle = async (kind, id, on) => {
    setBusy(kind + id)
    try { const r = await api('switch', { method: 'POST', body: JSON.stringify({ kind, id, on }) }); setNote({ text: r.text, tone: 'ok' }); await reload() } catch (err) { setNote({ text: err.message, tone: 'err' }) } finally { setBusy('') }
  }
  const on = watches.filter(w => w.on)
  const failing = on.filter(w => w.state === 'failing').length
  const open = incidents.filter(i => !i.closedAt).length
  const mine = watches.filter(w => !w.builtIn)
  const builtIn = watches.filter(w => w.builtIn)
  const routinesOn = routines.filter(r => r.state === 'on').length
  const rulesLive = houseRules.filter(r => r.status === 'trial' || r.status === 'active' || r.status === 'kept').length
  return h(Page, { title: 'Automations', sub: 'What daemon does without being asked: on a schedule, when a check fails, and by the rules you taught it.', at: board.at, onRefresh: () => void reload() },
    h(Stats, { items: [
      { label: 'Routines on', value: String(routinesOn), unit: '/ ' + routines.length, note: brokenRoutines.length ? plural(brokenRoutines.length, 'file') + ' not loading' : 'scheduled work', tone: brokenRoutines.length ? 'attention' : undefined },
      { label: 'Watches healthy', value: String(on.filter(w => w.state === 'ok').length), unit: '/ ' + on.length, note: 'checked by code, no model calls' },
      { label: 'Failing', value: String(failing), tone: failing ? 'bad' : undefined, note: failing ? 'see the red cards below' : 'nothing failing' },
      { label: 'Open incidents', value: String(open), tone: open ? 'bad' : undefined, note: plural(incidents.length, 'incident') + ' in 14 days' },
      { label: 'House rules', value: String(rulesLive), note: plural(houseRules.length, 'rule') + ' in all' },
    ] }),
    h('div', { className: 'dmp-ask' },
      h('span', null, 'To add one, ask daemon in a chat. It proposes the file and you press Apply in the Inbox.'),
      ASK_EXAMPLES.map(text => h(Button, { key: text, variant: 'outline', size: 'sm', onClick: () => startChat('daemon', text), title: 'Opens a new daemon chat with this in the box, not sent' }, text))),
    h(Note, { note }),
    h('div', { className: 'dmp-cols' },
      h(Panel, { title: 'Routines', count: routines.length },
        routines.length || brokenRoutines.length ? h('div', { className: 'dmp-rows' },
          routines.map(r => h(RoutineRow, { key: r.id, r, busy: busy !== '', toggle })),
          brokenRoutines.map(b => h('div', { className: 'dmp-row', key: 'broken-' + b.id },
            h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: 'error', size: 8 })), h('div', { className: 'dmp-row-main' }, h('span', null, b.id), h('span', { className: 'dmp-row-meta' }, b.message)))),
          gone ? unloaded.map(r => h(RoutineRow, { key: r.id, r, busy: true, toggle })) : null)
          : h(Empty, null, 'No routines yet.'),
        unloaded.length ? h('div', { className: 'dmp-acts', style: { marginTop: 6 } }, h(Button, { variant: 'ghost', size: 'sm', onClick: () => setGone(!gone), 'aria-expanded': gone },
          gone ? 'Hide finished one-off runs' : 'Show ' + plural(unloaded.length, 'finished one-off run'))) : null),
      h(Panel, { title: 'Incidents', count: incidents.length || undefined },
        incidents.length ? h('div', { className: 'dmp-rows' }, incidents.map(i => h('div', { className: 'dmp-row', key: i.id },
          h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: i.closedAt ? 'done' : 'error', size: 8 })),
          h('div', { className: 'dmp-row-main' }, h('span', null, i.watchId + (i.closedAt ? ' recovered' : ' failing')),
            h('span', { className: 'dmp-row-meta' }, 'opened ' + ago(i.openedAt) + (i.closedAt ? ' · closed ' + ago(i.closedAt) : '') + (i.ticketId ? ' · fix under way' : ''))))))
          : h(Empty, null, 'No incidents in the last 14 days.'))),
    h(Panel, { title: 'Your watches', count: mine.length },
      mine.length ? h('div', { className: 'dmp-watches' }, mine.map(w => h(WatchCard, { key: w.id, w, busy: busy !== '', toggle })))
        : h(Empty, null, 'No watches of your own yet. A watch checks something by code (a page, a test run, a disk) and tells you only when it changes.')),
    h(Panel, { title: 'Built-in checks', count: builtIn.length, hint: 'daemon watching itself: its connections, disk, backups and the machines it works on.' },
      h('div', { className: 'dmp-watches' }, builtIn.map(w => h(WatchCard, { key: w.id, w, busy: busy !== '', toggle })))),
    h(Panel, { title: 'House rules', count: houseRules.length },
      houseRules.length ? h('div', { className: 'dmp-rows' }, houseRules.map(r => h('div', { className: 'dmp-row', key: r.id },
        h('div', { className: 'dmp-row-main' },
          h('div', { className: 'dmp-row-title' }, h('span', null, r.name), h(Tag, { tone: r.status === 'trial' ? 'warning' : r.status === 'active' || r.status === 'kept' ? 'success' : 'neutral' }, r.status)),
          h('span', { className: 'dmp-row-meta' }, r.text)))))
        : h(Empty, null, 'No house rules yet. Correct daemon with /wrong or a thumbs down and it offers one.')))
}

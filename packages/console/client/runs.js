// Runs: daemon's background work running now with the worker's own words, what finished lately with
// its files to download, and a feed of what daemon did.
STYLES.push(`
.dmp-prog { margin: 4px 0 0; padding: 8px 10px; list-style: none; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-interactive-bg-hover); display: flex; flex-direction: column; gap: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dmp-prog time { margin-right: 8px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
`)

/** Fetches a Ticket's files as a .zip and hands it to the browser. */
async function downloadFiles(ticketId) {
  const res = await fetch('/api/daemon/files?ticket=' + encodeURIComponent(ticketId), { credentials: 'same-origin', signal: AbortSignal.timeout(120000) })
  if (!res.ok) {
    let body = {}
    try { body = await res.json() } catch {}
    throw new Error(body.error || ('HTTP ' + res.status))
  }
  const blob = await res.blob()
  const name = (/filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '') || [])[1] || 'daemon-work.zip'
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = name
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
  return name + ' (' + Math.max(1, Math.round(blob.size / 1024)) + ' KB, ' + (res.headers.get('x-daemon-files') || '?') + ' files)'
}

function Run({ run, onNote }) {
  const [busy, setBusy] = useState(false)
  const get = async () => {
    setBusy(true)
    try { onNote({ text: 'Downloaded ' + await downloadFiles(run.ticketId), tone: 'ok' }) } catch (err) { onNote({ text: err.message, tone: 'err' }) } finally { setBusy(false) }
  }
  const leg = run.leg ? 'leg ' + run.leg.number + (run.leg.endedAt ? '' : ', started ' + ago(run.leg.startedAt)) : 'not started'
  const dot = STAGE_DOT[run.stage] || 'idle'
  return h('div', { className: 'dmp-row dmp-rise' },
    h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: dot, size: dot === 'ongoing' ? 12 : 8 })),
    h('div', { className: 'dmp-row-main' },
      h('div', { className: 'dmp-row-title' }, h('span', null, run.title), h(Tag, { tone: STAGE_TONE[run.stage] || 'neutral' }, run.stage)),
      h('span', { className: 'dmp-row-meta' }, run.class + ' on ' + run.site + ' · ' + leg + ' · asked ' + ago(run.createdAt) + (run.reason ? ' · ' + run.reason : '')),
      run.progress.length ? h('ol', { className: 'dmp-prog', 'aria-label': 'What the worker says' }, run.progress.map((p, i) => h('li', { key: i }, h('time', { dateTime: p.at }, clock(p.at)), p.text))) : null,
      run.lastReport ? h('p', { className: 'dmp-text dmp-meta dmp-clamp', title: run.lastReport.summary }, run.lastReport.summary) : null),
    run.files ? h('span', { className: 'dmp-row-side' }, h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: () => void get() }, busy ? 'Packing' : 'Download files')) : null)
}

const FEED_TOPICS = [
  { value: 'all', label: 'All' }, { value: 'work', label: 'Work' }, { value: 'machines', label: 'Machines' }, { value: 'daemon', label: 'daemon' },
]
const RUNS_FEED_ROWS = 25

function RunsPage() {
  const { data, error, reload } = usePoll('runs', 4000)
  const [note, setNote] = useState({ text: '', tone: '' })
  const [topic, setTopic] = useState('all')
  const [feedRows, setFeedRows] = useState(RUNS_FEED_ROWS)
  if (!data) return h(Skeleton, { title: 'Runs', error })
  const waitingOnOwner = data.live.filter(r => r.stage === 'waiting-person' || r.stage === 'parked').length
  const events = topic === 'all' ? data.events : data.events.filter(e => topicOf(e.kind) === topic)
  const feed = h(Panel, { key: 'feed', title: 'What daemon did', side: h(Filters, { options: FEED_TOPICS, value: topic, onChange: (t) => { setTopic(t); setFeedRows(RUNS_FEED_ROWS) }, label: 'Show' }) },
    events.length ? h(Feed, { events, limit: feedRows, onMore: () => setFeedRows(n => n + RUNS_FEED_ROWS) }) : h(Empty, null, topic === 'all' ? 'Nothing recorded yet.' : 'Nothing of this kind lately.'))
  return h(Page, { title: 'Runs', sub: data.live.length === 0 ? 'Nothing is running.' : data.live.length + ' running or waiting' + (waitingOnOwner ? ' · ' + waitingOnOwner + ' waiting on you' : ''), at: data.at, onRefresh: () => void reload() },
    h(Note, { note }),
    data.live.length
      ? h(Panel, { title: 'Now', count: data.live.length }, h('div', { className: 'dmp-rows' }, data.live.map(r => h(Run, { key: r.ticketId, run: r, onNote: setNote }))))
      : h(AllClear, { title: 'Nothing running', mark: data.recent.length ? 'done' : 'idle' }, (data.recent.length ? '' : 'Nothing has finished yet either. ') + "Ask daemon for something as a background task and it shows here, with the worker's own words as it goes."),
    data.recent.length
      ? h('div', { className: 'dmp-cols even' },
        h(Panel, { title: 'Finished lately', count: data.recent.length },
          h('div', { className: 'dmp-rows' }, data.recent.map(r => h(Run, { key: r.ticketId, run: r, onNote: setNote })))),
        feed)
      : feed)
}

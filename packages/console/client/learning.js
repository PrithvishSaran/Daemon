// Learning: what daemon has learned and from what. Facts about the owner from their chats, house rules
// and lessons from their corrections, skills proven at night, what it measured about their machines,
// and the self-improvement search.
STYLES.push(`
.dmp-kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 16px; margin: 0; font-size: 13px; line-height: 20px; }
.dmp-kv dt { color: var(--dsw-alias-label-tertiary); }
.dmp-kv dd { margin: 0; overflow-wrap: anywhere; }
.dmp-sites { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
.dmp-site { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); }
.dmp-site-cmds { display: flex; flex-wrap: wrap; gap: 6px; }
.dmp-split { display: flex; gap: 2px; height: 4px; width: 120px; overflow: hidden; border-radius: 2px; background: var(--dsw-alias-interactive-bg-hover); }
.dmp-split i { display: block; height: 100%; }
`)

const FACT_KIND = { pinned: 'you asked me to remember', stated: 'you said', explicit: 'you said', deductive: 'worked out', inductive: 'pattern' }
const FACT_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'said', label: 'You said' },
  { value: 'worked', label: 'Worked out' },
  { value: 'pinned', label: 'Pinned' },
]
const FACT_GROUP = { pinned: 'pinned', stated: 'said', explicit: 'said', deductive: 'worked', inductive: 'worked' }
const FACTS_SHOWN = 10
const NIGHT_MODES = [['low', 'Low usage'], ['efficient', 'Efficient (recommended)'], ['high', 'High learning']]

function NightlyChoice({ onDone }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choose = async (mode) => {
    setBusy(true); setError('')
    try { onDone((await api('settings', { method: 'POST', body: JSON.stringify({ patch: { learner: { enabled: true, mode } }, summary: 'learning ' + mode }) })).text) } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return h('div', { className: 'dmp-banner' },
    h('p', { className: 'dmp-text' }, 'Nightly learning is off, so finished work and your corrections are not turned into tested skills. Choose how much quota it may use (Settings > Daemon has the details and a custom option):'),
    h('div', { className: 'dmp-acts', style: { marginTop: 10 } }, NIGHT_MODES.map(([id, label]) => h(Button, { key: id, size: 'sm', variant: id === 'efficient' ? 'primary' : 'outline', disabled: busy, onClick: () => void choose(id) }, label))),
    error ? h('p', { className: 'dmp-msg err', role: 'alert' }, error) : null)
}

/** How often a rule or skill helped against how often it hurt. */
function Split({ good, harm }) {
  const total = good + harm
  return h('span', { className: 'dmp-split', role: 'img', 'aria-label': good + ' helped, ' + harm + ' hurt' },
    total ? h('i', { style: { width: (good / total) * 100 + '%', background: 'var(--dsw-alias-state-success-primary)' } }) : null,
    total ? h('i', { style: { width: (harm / total) * 100 + '%', background: 'var(--dsw-alias-state-error-primary)' } }) : null)
}

function Facts({ memory }) {
  const [filter, setFilter] = useState('all')
  const [all, setAll] = useState(false)
  const last = memory.runs[0]
  const facts = memory.facts.filter(f => filter === 'all' || FACT_GROUP[f.kind] === filter)
  return h(Panel, {
    title: 'About you', count: memory.total,
    side: h(SegmentedControl, { id: 'dmp-fact-filter', value: filter, options: FACT_FILTERS, onChange: (v) => { setFilter(v); setAll(false) }, label: 'Show facts' }),
    hint: (memory.enabled ? 'Learned in the background from your chats.' : 'Background learning is off (/memory on turns it back on).')
      + (last ? ' Last read ' + ago(last.at) + (last.accepted ? ', ' + last.accepted + ' new.' : ', nothing new.') : ''),
  },
  facts.length ? h('div', { className: 'dmp-rows' }, (all ? facts : facts.slice(0, FACTS_SHOWN)).map(f => h('div', { className: 'dmp-row', key: f.id },
    h('div', { className: 'dmp-row-main' },
      h('span', null, f.text),
      h('span', { className: 'dmp-row-meta' }, (FACT_KIND[f.kind] || f.kind) + ' · ' + ago(f.at))))))
    : h(Empty, null, memory.facts.length ? 'None of this kind.' : 'Nothing yet: it learns as you talk with it.'),
  facts.length > FACTS_SHOWN ? h('div', { className: 'dmp-acts', style: { marginTop: 8 } }, h(Button, { variant: 'ghost', size: 'sm', onClick: () => setAll(!all) }, all ? 'Show fewer' : 'Show all ' + facts.length)) : null)
}

function Nightly({ nightly, skills, evolve, onDone }) {
  const tried = Object.entries(nightly.candidates)
  return h(Panel, { title: 'At night', count: skills.length || undefined },
    nightly.enabled ? h('dl', { className: 'dmp-kv' },
      h('dt', null, 'Mode'), h('dd', null, h(Tag, { tone: 'info' }, nightly.mode), ' from ' + nightly.at),
      h('dt', null, 'Last run'), h('dd', null, nightly.lastRun ? nightly.lastRun.day + ', ' + nightly.lastRun.state + ', ' + plural(nightly.lastRun.edits, 'change') : 'not yet'),
      h('dt', null, 'Collected'), h('dd', null, plural(nightly.episodes, 'episode')),
      h('dt', null, 'Lessons tried'), h('dd', null, tried.length ? h('span', { className: 'dmp-acts' }, tried.map(([k, n]) => h('span', { className: 'dmp-chip', key: k }, n + ' ' + k))) : 'none yet'),
      h('dt', null, 'Self-improvement'), h('dd', null, evolve.enabled ? plural(evolve.rounds, 'round') + (evolve.lastRoundAt ? ', last ' + ago(evolve.lastRoundAt) : '') : 'off until weeks of nightly learning'))
      : h(NightlyChoice, { onDone }),
    skills.length ? h('div', { className: 'dmp-rows', style: { marginTop: 10 } }, skills.map(s => h('div', { className: 'dmp-row', key: s.name },
      h('div', { className: 'dmp-row-main' },
        h('span', { className: 'dmp-row-title' }, h('span', null, s.name), h(Split, { good: s.helpful, harm: s.harmful })),
        h('span', { className: 'dmp-row-meta' }, s.description))))) : null)
}

function LearningPage() {
  const { data, error, reload } = usePoll('learning', 15000)
  const [note, setNote] = useState('')
  if (!data) return h(Skeleton, { title: 'Learning', error })
  const { memory, short, nightly, sites, evolve } = data
  const liveRules = short.rules.filter(r => r.status === 'trial' || r.status === 'active')
  const skills = nightly.skills.filter(s => s.status === 'active')
  const machineFacts = sites.reduce((n, s) => n + s.facts, 0)
  return h(Page, { title: 'Learning', sub: 'What daemon has learned, and from what. Everything here comes from its own records.', at: data.at, onRefresh: () => void reload() },
    note ? h('p', { className: 'dmp-msg', role: 'status' }, note) : null,
    h(Stats, { items: [
      { label: 'Known about you', value: String(memory.total), note: memory.enabled ? 'learning in the background' : 'background learning off' },
      { label: 'House rules in force', value: String(liveRules.length), note: liveRules.filter(r => r.status === 'trial').length + ' on trial' },
      { label: 'Skills proven at night', value: String(skills.length), note: nightly.enabled ? nightly.mode + ' mode' : 'nightly learning off', tone: nightly.enabled ? undefined : 'attention' },
      { label: 'Facts about your machines', value: String(machineFacts), note: plural(sites.length, 'machine or project', 'machines and projects') },
    ] }),
    h('div', { className: 'dmp-cols' },
      h(Facts, { memory }),
      h(Nightly, { nightly, skills, evolve, onDone: (t) => { setNote(t); void reload() } })),
    h(Panel, { title: 'From your corrections', count: short.rules.length + short.cards.length || undefined, hint: short.enabled ? 'Say /wrong, give a thumbs down or /teach a rule: daemon drafts a lesson, you keep it, and it runs on trial.' : 'The short loop is off (Settings > Daemon).' },
      short.rules.length || short.cards.length ? h('div', { className: 'dmp-rows' },
        short.rules.map(r => h('div', { className: 'dmp-row', key: r.id },
          h('div', { className: 'dmp-row-main' },
            h('span', { className: 'dmp-row-title' }, h('span', null, r.name), h(Tag, { tone: r.status === 'trial' ? 'warning' : r.status === 'active' ? 'success' : 'neutral' }, r.status), h(Split, { good: r.good, harm: r.harm })),
            h('span', { className: 'dmp-text' }, r.text),
            h('span', { className: 'dmp-row-meta' }, 'helped ' + r.good + ' · hurt ' + r.harm + ' · ' + ago(r.updatedAt))))),
        short.cards.map(c => h('div', { className: 'dmp-row', key: c.id },
          h('div', { className: 'dmp-row-main' },
            h('span', { className: 'dmp-row-title' }, h(Tag, { tone: c.state === 'kept' ? 'success' : c.state === 'offered' ? 'info' : 'neutral' }, 'lesson ' + c.state), h('span', { className: 'dmp-meta' }, c.origin + ' · ' + ago(c.at))),
            h('span', { className: 'dmp-text' }, c.text)))))
        : h(Empty, null, 'No corrections yet.')),
    h(Panel, { title: 'About your machines', count: sites.length || undefined },
      sites.length ? h('div', { className: 'dmp-sites' }, sites.map(s => h('div', { className: 'dmp-site', key: s.name },
        h('div', { className: 'dmp-row-title' }, h('span', null, s.name), h(Tag, { tone: 'neutral' }, s.kind === 'machine' ? 'machine' : 'project'), h('span', { className: 'dmp-meta' }, plural(s.facts, 'fact'))),
        s.commands.length ? h('div', { className: 'dmp-site-cmds' }, s.commands.map(c => h('code', { className: 'dmp-code', key: c }, c))) : null,
        s.limits.map(l => h('span', { className: 'dmp-meta', key: l.key }, 'Learned the hard way (' + l.seen + '×): ' + l.text)))))
        : h(Empty, null, 'No machines or projects yet.')))
}

// Settings > Daemon: chat platforms (bot tokens go in through password fields and are never sent
// back; which account is the owner's; trusted Discord servers), the machines and folders daemon can
// work on, daemon's main switches and learning mode, and any other settings change as JSON.
STYLES.push(`
.dmc { display: flex; flex-direction: column; width: 100%; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.dmc h3 { margin: 24px 0 4px; font-size: 14px; font-weight: 600; }
.dmc h3:first-child { margin-top: 0; }
.dmc-note { margin: 0 0 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dmc-row { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dmc-row-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dmc-state { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dmc-state.on { color: var(--dsw-alias-state-success-primary); }
.dmc-state.bad { color: var(--dsw-alias-state-error-primary); }
.dmc-form { display: flex; flex-direction: column; gap: 12px; padding: 12px 0 16px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dmc-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dmc-form details { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dmc-form summary { cursor: pointer; }
.dmc-form ol { margin: 6px 0 0; padding-left: 18px; }
.dmc-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.dmc-msg { margin: 0; font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.dmc-msg.err { color: var(--dsw-alias-state-error-primary); }
.dmc-msg.ok { color: var(--dsw-alias-label-secondary); }
.dmc textarea { width: 100%; box-sizing: border-box; min-height: 88px; padding: 8px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: transparent; color: inherit; font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; resize: vertical; }
`)

function stateOf(p) {
  const missing = p.secrets.some(s => !s.set)
  if (p.enabled) return { text: p.state, tone: p.state.startsWith('stopped') ? 'bad' : 'on' }
  return { text: missing ? 'off, not set up' : 'off', tone: '' }
}

function PlatformForm({ p, onDone, onCancel }) {
  const initial = {}
  for (const f of p.fields) {
    const cur = p.settings[f.path.join('.')]
    initial[f.path.join('.')] = cur === undefined || cur === null ? '' : Array.isArray(cur) ? cur.join(', ') : String(cur)
  }
  const [fields, setFields] = useState(initial)
  const [secrets, setSecrets] = useState({})
  const [on, setOn] = useState(p.enabled || p.secrets.some(s => !s.set))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const save = async (e) => {
    e.preventDefault()
    const body = { platform: p.id }
    if (on !== p.enabled) body.enabled = on
    const settings = {}
    for (const f of p.fields) {
      const key = f.path.join('.')
      if (fields[key] === initial[key]) continue
      let value = fields[key].trim()
      if (f.type === 'number') value = Number(value)
      if (f.type === 'list') value = value.split(',').map(x => x.trim()).filter(Boolean)
      let at = settings
      f.path.slice(0, -1).forEach(k => { at = at[k] = at[k] || {} })
      at[f.path[f.path.length - 1]] = value
    }
    if (Object.keys(settings).length) body.settings = settings
    const typed = {}
    for (const s of p.secrets) if ((secrets[s.key] || '').trim()) typed[s.key] = secrets[s.key].trim()
    if (Object.keys(typed).length) body.secrets = typed
    setBusy(true); setError('')
    try {
      const r = await api('platforms', { method: 'POST', body: JSON.stringify(body) })
      setSecrets({})
      onDone(r.text)
    } catch (err) {
      setError(err.message); setBusy(false)
    }
  }

  return h('form', { className: 'dmc-form', noValidate: true, onSubmit: save },
    h('details', null, h('summary', null, 'How to set up ' + p.label), h('ol', null, p.steps.map((s, i) => h('li', { key: i }, s)))),
    p.fields.map(f => {
      const key = f.path.join('.')
      return h('label', { key }, f.label, h(Input, {
        type: f.type === 'number' ? 'number' : 'text', autoComplete: 'off', value: fields[key],
        onChange: e => setFields({ ...fields, [key]: e.target.value }),
      }))
    }),
    p.secrets.map(s => h('label', { key: s.key }, s.label + (s.set ? ' (saved)' : ' (not set)'), h(Input, {
      type: 'password', autoComplete: 'new-password', spellCheck: false, value: secrets[s.key] || '',
      placeholder: s.set ? 'Leave empty to keep the saved one' : 'Paste it here' + (s.hint ? ' (' + s.hint + ')' : ''),
      onChange: e => setSecrets({ ...secrets, [s.key]: e.target.value }),
    }))),
    h('div', { className: 'dmc-actions' }, h(Switch, { checked: on, onChange: setOn, label: 'Connected' }), h('span', null, 'Connected')),
    h('div', { className: 'dmc-actions' },
      h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: busy }, busy ? 'Saving' : 'Save'),
      h(Button, { variant: 'outline', size: 'sm', onClick: onCancel, disabled: busy }, 'Cancel')),
    error ? h('p', { className: 'dmc-msg err', role: 'alert' }, error) : null)
}

/** The servers the Discord bot is in: trusted ones answer the owner and approved people; the rest are ignored. */
function Servers({ p, onDone }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!p.servers) return null
  const trusted = p.servers.filter(s => s.trusted).map(s => s.id)
  const set = async (id, on) => {
    setBusy(true); setError('')
    const servers = on ? [...trusted, id] : trusted.filter(x => x !== id)
    try { onDone((await api('platforms', { method: 'POST', body: JSON.stringify({ platform: p.id, settings: { servers } }) })).text) } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return h('div', { className: 'dmc-form' },
    h('span', null, 'Servers the bot is in'),
    p.servers.length === 0
      ? h('p', { className: 'dmc-note' }, 'None yet. Add the bot to a server (step 4); daemon then asks you whether to trust it.')
      : p.servers.map(s => h('div', { className: 'dmc-row', key: s.id },
        h('div', { className: 'dmc-row-text' }, h('span', null, s.name),
          h('span', { className: 'dmc-state' + (s.trusted ? ' on' : '') }, s.trusted ? 'trusted: you and people you approved can @mention daemon here' : 'ignored: nobody there gets an answer')),
        h(Switch, { checked: s.trusted, disabled: busy, label: 'Trust ' + s.name, onChange: on => void set(s.id, on) }))),
    error ? h('p', { className: 'dmc-msg err', role: 'alert' }, error) : null)
}

/** People who wrote to a bot: the owner says which account is theirs. */
function Accounts({ p, onDone }) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  if (!p.accounts) return null
  const claim = async (a) => {
    setBusy(a.accountId); setError('')
    try { onDone((await api('owner-account', { method: 'POST', body: JSON.stringify({ accountId: a.accountId }) })).text) } catch (err) { setError(err.message) } finally { setBusy('') }
  }
  return h('div', { className: 'dmc-form' },
    h('span', null, 'Which account is you'),
    p.accounts.length === 0
      ? h('p', { className: 'dmc-note' }, 'Nobody has written to the ' + p.label + ' bot yet. Send it a direct message once, then press "This is me" here.')
      : p.accounts.map(a => h('div', { className: 'dmc-row', key: a.accountId },
        h('div', { className: 'dmc-row-text' }, h('span', null, a.name || a.accountId),
          h('span', { className: 'dmc-state' + (a.owner ? ' on' : '') }, a.owner ? 'you: daemon answers this account as its owner'
            : (a.lastText ? '"' + a.lastText + '"' : 'no messages yet') + (a.lastSeenAt ? ' · ' + ago(a.lastSeenAt) : ''))),
        a.owner ? null : h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '', onClick: () => void claim(a) }, busy === a.accountId ? 'Saving' : 'This is me'))),
    error ? h('p', { className: 'dmc-msg err', role: 'alert' }, error) : null)
}

function Platforms() {
  const [view, setView] = useState(null)
  const [open, setOpen] = useState(null)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const load = useCallback(async () => {
    try { setView(await api('platforms')); setError('') } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => {
    void load()
    if (open) return undefined
    const timer = setInterval(load, 5000)
    return () => clearInterval(timer)
  }, [load, open])

  return h(React.Fragment, null,
    h('h3', null, 'Chat platforms'),
    h('p', { className: 'dmc-note' }, view ? 'Bot tokens are kept in ' + view.credentialsFile + ' and are never shown here. A change reconnects that platform at once.' : 'Loading'),
    error ? h('p', { className: 'dmc-msg err', role: 'alert' }, error) : null,
    view ? view.platforms.map(p => {
      const st = stateOf(p)
      const missing = p.secrets.some(s => !s.set)
      const unclaimed = p.enabled && p.accounts && !p.accounts.some(a => a.owner)
      const untrusted = p.servers ? p.servers.filter(s => !s.trusted).length : 0
      const extra = (unclaimed ? ' · say which account is yours' : '') + (untrusted ? ' · ' + untrusted + ' server' + (untrusted === 1 ? '' : 's') + ' not trusted' : '')
      const changed = (text) => { setNote(text); void load() }
      return h(React.Fragment, { key: p.id },
        h('div', { className: 'dmc-row' },
          h('div', { className: 'dmc-row-text' }, h('span', null, p.label), h('span', { className: 'dmc-state ' + st.tone }, st.text + extra)),
          h(Button, { variant: 'outline', size: 'sm', 'aria-expanded': open === p.id, onClick: () => setOpen(open === p.id ? null : p.id) },
            open === p.id ? 'Close' : (p.enabled || !missing ? 'Edit' : 'Set up'))),
        open === p.id ? h(React.Fragment, null,
          h(PlatformForm, { p, onCancel: () => setOpen(null), onDone: (text) => { setNote(text); setOpen(null); void load() } }),
          h(Servers, { p, onDone: changed }),
          h(Accounts, { p, onDone: changed })) : null)
    }) : null,
    note ? h('p', { className: 'dmc-msg ok', role: 'status' }, note) : null)
}

/**
 * Where daemon can work and on whose files: this server, each linked machine and the folders it
 * offers. Offering a folder is typed on that machine (the server cannot widen its own reach).
 */
function Machines() {
  const [view, setView] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const load = async () => {
      try { const v = await api('machines'); if (live) { setView(v); setError('') } } catch (err) { if (live) setError(err.message) }
    }
    void load()
    const timer = setInterval(load, 10000)
    return () => { live = false; clearInterval(timer) }
  }, [])
  const access = f => f.access === 'write' ? 'read and write: work can change it directly, or on a copy' : 'read-only: work runs on a copy there'
  return h(React.Fragment, null,
    h('h3', null, 'Machines and folders'),
    h('p', { className: 'dmc-note' }, 'daemon runs on this server. Work on another machine\'s files runs on that machine, through its link: ask in any chat, for example "on my laptop, in daemon: run the tests". Files you send in a Discord message or upload in a chat here go with work on this server' + (view ? ' and are kept ' + view.keptDays + ' days.' : '.')),
    error ? h('p', { className: 'dmc-msg err', role: 'alert' }, error) : null,
    view ? view.machines.map(m => h('div', { className: 'dmc-form', key: m.name },
      h('div', { className: 'dmc-row-text' }, h('span', null, m.name + (m.local ? ' (this server)' : '')),
        h('span', { className: 'dmc-state' + (m.linked ? ' on' : '') }, m.state + (m.platform ? ' · ' + m.platform : '') + (m.audit ? ' · audit failing: ' + m.audit : ''))),
      m.local
        ? h('p', { className: 'dmc-note' }, view.roots.length ? 'Folders here that work may name by path: ' + view.roots.join(', ') + '.' : 'No folders here are open to work by path (Policy tickets.attachRoots); work here gets its own new folder, and its files download from the Runs page.')
        : h(React.Fragment, null,
          m.folders.length
            ? m.folders.map(f => h('div', { className: 'dmc-row', key: f.name }, h('div', { className: 'dmc-row-text' }, h('span', null, m.name + ':' + f.name), h('span', { className: 'dmc-state' }, f.path + ' · ' + access(f)))))
            : h('p', { className: 'dmc-note' }, m.linked ? 'It offers no folders yet.' : 'Its folders show here while it is linked.'),
          m.state === 'not paired'
            ? h('p', { className: 'dmc-note' }, 'Pair it: send /site pair as ' + m.name + ' to daemon, then run the join command it gives you on that machine.')
            : h('details', null, h('summary', null, 'Offer another folder from ' + m.name),
              h('ol', null,
                h('li', null, 'On ' + m.name + ', open a terminal in its daemon folder.'),
                h('li', null, 'Run: node site-link/src/cli.ts offer "<the folder>" as <a short name>  (add --write to let work change it directly).'),
                h('li', null, 'It appears here within seconds as ' + m.name + ':<name>. To stop offering one: node site-link/src/cli.ts withdraw <name>.'))))
    )) : h('p', { className: 'dmc-note' }, 'Loading'))
}

const SWITCHES = [
  ['memory.level1.enabled', 'Memory Level 1', 'Reads finished conversations for facts about people.'],
  ['learner.short.enabled', 'Short loop', 'Lessons from your corrections (/wrong, thumbs down), kept on trial.'],
  ['evolve.enabled', 'Self-improvement search (Evolve)', 'Opens after weeks of learning nights.'],
]

const LEARNING = [
  ['off', 'Off', 'No nightly learning. Lessons from your corrections still work.'],
  ['low', 'Low usage', 'Up to 0.5 weekly-% a day: one lesson tested a night, short replays.'],
  ['efficient', 'Efficient', 'Up to 1.5 weekly-% a day: the lessons with the most evidence are tested first. Recommended.'],
  ['high', 'High learning', 'Up to 4 weekly-% a day: more lessons, five seeds each, longer replays.'],
  ['custom', 'Custom', 'Your own limits: learner.* and caps.learningDailyPct, under "Change any other setting".'],
]

function at(obj, path) {
  return path.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), obj)
}
function nest(path, value) {
  return path.split('.').reduceRight((v, k) => ({ [k]: v }), value)
}

function LearningMode({ value, busy, apply }) {
  const current = at(value, 'learner.enabled') === true ? at(value, 'learner.mode') : 'off'
  const entry = LEARNING.find(m => m[0] === current) || LEARNING[0]
  return h('div', { className: 'dmc-form' },
    h('div', { className: 'dmc-row-text' }, h('span', null, 'Learning at night'), h('span', { className: 'dmc-state' }, entry[2])),
    h('div', { className: 'dmc-actions', role: 'group', 'aria-label': 'Learning at night' },
      LEARNING.map(([id, label]) => h(Button, {
        key: id, size: 'sm', variant: id === current ? 'primary' : 'outline', disabled: busy, 'aria-pressed': id === current,
        onClick: () => { if (id !== current) void apply({ patch: id === 'off' ? { learner: { enabled: false } } : { learner: { enabled: true, mode: id } }, summary: 'learning ' + id }) },
      }, label))))
}

function Settings() {
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const [patch, setPatch] = useState('')
  const [msg, setMsg] = useState({ text: '', tone: '' })
  const load = useCallback(async () => {
    try { setView(await api('settings')) } catch (err) { setMsg({ text: err.message, tone: 'err' }) }
  }, [])
  useEffect(() => {
    if (view) return undefined
    void load()
    const timer = setInterval(load, 5000)
    return () => clearInterval(timer)
  }, [load, view])

  const apply = async (body) => {
    setBusy(true); setMsg({ text: '', tone: '' })
    try {
      const r = await api('settings', { method: 'POST', body: JSON.stringify(body) })
      setMsg({ text: r.text, tone: 'ok' }); await load(); return true
    } catch (err) {
      setMsg({ text: err.message, tone: 'err' }); return false
    } finally { setBusy(false) }
  }
  const applyJson = async () => {
    let value
    try { value = JSON.parse(patch) } catch { setMsg({ text: 'That is not JSON: write the settings to change, e.g. {"gateway":{"wordCaps":{"answer":150}}}', tone: 'err' }); return }
    if (await apply({ patch: value, summary: 'changed in Settings > Daemon' })) setPatch('')
  }

  return h(React.Fragment, null,
    h('h3', null, 'Settings'),
    h('p', { className: 'dmc-note' }, view ? 'Revision ' + view.revision + '. Prices, routes and quota stay in policy/pending.yaml.' : 'Loading'),
    view ? SWITCHES.map(([path, title, desc]) => h('div', { className: 'dmc-row', key: path },
      h('div', { className: 'dmc-row-text' }, h('span', null, title), h('span', { className: 'dmc-state' }, desc)),
      h(Switch, { checked: at(view.value, path) === true, disabled: busy, label: title, onChange: next => void apply({ patch: nest(path, next), summary: title + (next ? ' on' : ' off') }) }))) : null,
    view ? h(LearningMode, { value: view.value, busy, apply }) : null,
    h('details', { className: 'dmc-form' },
      h('summary', null, 'Change any other setting'),
      h('label', null, 'Only the settings to change, as JSON nested by section',
        h('textarea', { value: patch, spellCheck: false, placeholder: '{"gateway":{"wordCaps":{"answer":150}}}', onChange: e => setPatch(e.target.value) })),
      h('div', { className: 'dmc-actions' }, h(Button, { variant: 'primary', size: 'sm', disabled: busy || !patch.trim(), onClick: () => void applyJson() }, 'Apply'))),
    msg.text ? h('p', { className: 'dmc-msg ' + msg.tone, role: msg.tone === 'err' ? 'alert' : 'status' }, msg.text) : null)
}

function DaemonSection() {
  return h('div', { className: 'dmc' },
    h('p', { className: 'dmc-note' }, 'daemon, your assistant: where people reach it and how it learns. You can also ask the chat to change any of this.'),
    h(Platforms), h(Machines), h(Settings))
}

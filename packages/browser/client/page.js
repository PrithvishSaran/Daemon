// The app's Browser page: every open session (chats', background work's, logins') with one watched
// live, a place to open a page, and the owner's logins. App chats browse in the owner's own Chrome instead.
STYLES.push(`
.dbw { box-sizing: border-box; height: 100%; overflow-y: auto; padding: 28px 32px 40px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.dbw-inner { max-width: 1320px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.dbw-head { display: flex; align-items: flex-end; gap: 16px; flex-wrap: wrap; }
.dbw-head > div:first-child { flex: 1; min-width: 240px; }
.dbw h1 { margin: 0; font-size: 22px; line-height: 30px; font-weight: 600; letter-spacing: -0.2px; }
.dbw-head .dbw-go { flex: 0 1 460px; min-width: 260px; }
.dbw-sub { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.dbw-cols { display: grid; grid-template-columns: 320px minmax(0, 1fr); gap: 16px; align-items: start; }
.dbw-side { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.dbw-panel > header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.dbw-panel > header h2 { flex: 1; margin: 0; }
.dbw-count { color: var(--dsw-alias-label-tertiary); font-size: 13px; font-variant-numeric: tabular-nums; }
.dbw-ask { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border: 0.5px solid var(--dsw-alias-state-warn-label); border-radius: var(--dsw-radius-lg); }
.dbw-ask > div:first-child { flex: 1; min-width: 220px; }
.dbw-rows { display: flex; flex-direction: column; margin: 0 -8px; }
.dbw-row { box-sizing: border-box; display: flex; gap: 10px; align-items: flex-start; width: 100%; margin: 0; padding: 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; text-align: left; }
.dbw-row > :first-child { flex: none; display: grid; place-items: center; width: 16px; height: 22px; }
button.dbw-row { cursor: pointer; transition: background-color 120ms ease-out; }
@media (hover: hover) { button.dbw-row:hover { background: var(--dsw-alias-interactive-bg-hover); } }
button.dbw-row[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover); }
button.dbw-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: -2px; }
.dbw-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.dbw-row-main > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dbw-row-main > span:first-child { font-weight: 500; }
.dbw-row-main > .dbw-meta { white-space: nowrap; }
.dbw-form { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dbw-form > span > * { box-sizing: border-box; width: 100%; }
.dbw-watch { min-width: 0; }
.dbw-watch > .dbw-panel { padding: 10px 12px 12px; }
.dbw-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; min-height: 360px; padding: 32px 24px; text-align: center; }
.dbw-empty h2 { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; }
.dbw-empty .dbw-meta { max-width: 420px; font-size: 13px; line-height: 20px; }
.dbw-rise { animation: dbw-in 200ms cubic-bezier(.2, .7, .2, 1) both; }
@keyframes dbw-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .dbw-rise { animation: none; } button.dbw-row { transition: none; } }
@media (max-width: 900px) { .dbw { padding: 20px 16px 32px; } .dbw-cols { grid-template-columns: minmax(0, 1fr); } .dbw-cols > .dbw-watch { order: -1; } }
`)

function LoginForm({ onStarted, onError }) {
  const [profile, setProfile] = useState('')
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const valid = /^[a-z0-9][a-z0-9-]{0,39}$/.test(profile) && address(url) !== ''
  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    try {
      const { id } = await call('login/start', { profile, url: address(url) })
      onError('')
      onStarted(id)
      setProfile('')
      setUrl('')
    } catch (err) { onError(err.message) } finally { setBusy(false) }
  }
  return h('form', { className: 'dbw-form', onSubmit: e => void submit(e) },
    h('span', null, h(Input, { value: profile, onChange: e => setProfile(e.target.value.toLowerCase()), placeholder: 'Name, like github or work-mail', 'aria-label': 'Name for this login' })),
    h('span', null, h(Input, { value: url, onChange: e => setUrl(e.target.value), placeholder: 'Sign-in page, like github.com/login', 'aria-label': 'Sign-in page', inputMode: 'url', autoCapitalize: 'off', spellCheck: false })),
    h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: !valid || busy }, busy ? 'Opening…' : 'Open and log in'),
    h('p', { className: 'dbw-meta' }, 'You log in yourself in the live view. Agents never see the password, and can then work in this login.'))
}

function SessionRow({ s, selected, onPick }) {
  const active = agentActive(s)
  return h('button', { type: 'button', className: 'dbw-row dbw-rise', 'aria-pressed': selected, onClick: onPick },
    h('span', null, h(StateDot, { state: s.wheel === 'owner' ? 'warning' : active ? 'ongoing' : 'idle', size: active ? 12 : 8 })),
    h('span', { className: 'dbw-row-main' },
      h('span', { title: s.url }, place(s.url)),
      h('span', { className: 'dbw-meta' }, owner(s) + ' · ' + (s.wheel === 'owner' ? 'you have control' : active ? 'agent browsing now' : 'used ' + ago(s.lastUsed)))))
}

function BrowserPage() {
  const { state, error, setError, reload } = useBrowserState()
  const [selected, setSelected] = useState(null)
  const [adding, setAdding] = useState(false)
  const watching = useRef(null)
  // On a phone the live view sits above the lists; bring it into view when a session is picked.
  useEffect(() => {
    if (selected !== null && window.matchMedia('(max-width: 900px)').matches) watching.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [selected])

  const act = async (work) => {
    try { await work(); setError(''); await reload() } catch (err) { setError(err.message) }
  }
  const open = url => act(async () => { setSelected((await call('open', { url })).id) })
  const startLogin = request => act(async () => { setSelected((await call('login/start', { profile: request.profile, url: request.url })).id) })

  const sessions = state ? state.sessions : []
  const profiles = state ? state.profiles : []
  const asks = state ? state.logins.filter(l => l.status === 'waiting') : []
  const session = sessions.find(s => s.id === selected) || null
  const login = session && state ? state.logins.find(l => l.profile === session.profile) : null

  return h('div', { className: 'dbw' }, h('div', { className: 'dbw-inner' },
    h('header', { className: 'dbw-head' },
      h('div', null,
        h('h1', null, 'Browser'),
        h('p', { className: 'dbw-sub' }, state ? state.machine.summary : 'Reading this machine…')),
      h(GoBar, { placeholder: 'Open a page, like example.com', label: 'Open', busyLabel: 'Opening', onOpen: open })),
    error ? h('p', { className: 'dbw-error', role: 'alert' }, error) : null,
    asks.map(ask => h('div', { key: ask.profile, className: 'dbw-ask dbw-rise' },
      h('div', null,
        h('div', { style: { fontWeight: 500 } }, 'An agent needs you to log in to ' + place(ask.url)),
        h('p', { className: 'dbw-meta' }, ask.reason)),
      h('div', { className: 'dbw-acts' },
        h(Button, { variant: 'primary', size: 'sm', onClick: () => void startLogin(ask) }, 'Open and log in'),
        h(Button, { variant: 'ghost', size: 'sm', onClick: () => void act(() => call('login/decline', { profile: ask.profile })) }, 'Decline')))),
    h('div', { className: 'dbw-cols' },
      h('div', { className: 'dbw-side' },
        h('section', { className: 'dbw-panel' },
          h('header', null, h('h2', null, 'Open sessions'), h('span', { className: 'dbw-count' }, String(sessions.length))),
          sessions.length === 0 ? h('p', { className: 'dbw-meta' }, 'None open. Background work\'s browsing appears here; app chats use your own Chrome.') : null,
          h('div', { className: 'dbw-rows' }, sessions.map(s => h(SessionRow, { key: s.id, s, selected: s.id === selected, onPick: () => setSelected(s.id) })))),
        h('section', { className: 'dbw-panel' },
          h('header', null, h('h2', null, 'Logins'), h(Button, { variant: 'ghost', size: 'sm', 'aria-expanded': adding, onClick: () => setAdding(v => !v) }, adding ? 'Cancel' : 'Add')),
          profiles.length === 0 && !adding ? h('p', { className: 'dbw-meta' }, 'None yet. Log in to a site once and agents can work in it without your password.') : null,
          h('div', { className: 'dbw-rows' }, profiles.map(p => h('div', { key: p.name, className: 'dbw-row' },
            h('span', null, h(StateDot, { state: p.loggedInAt ? 'done' : 'idle', size: 8 })),
            h('span', { className: 'dbw-row-main' }, h('span', null, p.name), h('span', { className: 'dbw-meta' }, p.site || 'No login finished yet')),
            h(Button, { variant: 'ghost', size: 'sm', 'aria-label': 'Forget the login ' + p.name, onClick: () => {
              if (window.confirm('Forget the login "' + p.name + '"? Agents can no longer use it, and you would have to log in again.')) void act(() => call('profile/delete', { profile: p.name }))
            } }, 'Forget')))),
          adding ? h(LoginForm, { onStarted: (id) => { setSelected(id); setAdding(false); void reload() }, onError: setError }) : null)),
      h('div', { className: 'dbw-watch', ref: watching },
        session
          ? h('div', { className: 'dbw-panel' }, h(Viewer, { key: session.id, session, login, onChanged: reload, onError: setError }))
          : h('section', { className: 'dbw-panel' }, h('div', { className: 'dbw-empty' },
            h(IconGlobeOutlineRegular, { size: 28 }),
            h('h2', null, sessions.length > 0 ? 'Pick a session to watch it live' : 'Nothing open'),
            h('p', { className: 'dbw-meta' }, sessions.length > 0
              ? 'You see the page as the agent does and can take control at any point.'
              : 'Agents open pages here when they browse. Open one yourself with the address bar above, or add a login for them.')))))))
}

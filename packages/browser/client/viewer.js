// One session on screen: back/forward/reload and the address, who has the wheel, the page's tabs, the
// live picture and a status line. `fill` lays it out edge to edge (full screen).
STYLES.push(`
.dbw-viewer { display: flex; flex-direction: column; min-width: 0; }
.dbw-viewer[data-fill="true"] { height: 100%; }
.dbw-viewer.dbw-full { position: fixed; inset: 0; z-index: 50; padding: max(8px, env(safe-area-inset-top)) 8px max(8px, env(safe-area-inset-bottom)); background: var(--dsw-alias-bg-layer-1); }
.dbw-viewer.dbw-full .dbw-stage { flex: 1; min-height: 0; aspect-ratio: auto; }
.dbw-bar { display: flex; gap: 4px; align-items: center; padding: 0 0 8px; }
.dbw-viewer[data-fill="true"] .dbw-bar { padding: 6px 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dbw-nav { display: flex; gap: 0; flex: none; }
.dbw-url { flex: 1; min-width: 80px; }
.dbw-url > * { box-sizing: border-box; width: 100%; }
.dbw-tabs { display: flex; gap: 4px; overflow-x: auto; padding: 0 0 8px; }
.dbw-viewer[data-fill="true"] .dbw-tabs { padding: 6px 8px 0; }
.dbw-tab { flex: 0 1 180px; min-width: 88px; overflow: hidden; padding: 3px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; text-align: left; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.dbw-tab[aria-selected="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dbw-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: -2px; }
.dbw-status { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 6px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dbw-viewer[data-fill="true"] .dbw-status { padding: 6px 10px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dbw-status > span:nth-child(2) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`)

function Viewer({ session, login, onChanged, onError, fill }) {
  const [url, setUrl] = useState(session.url)
  const [full, setFull] = useState(false)
  const [tabs, readTabs] = useTabs(session.id)
  useEffect(() => { setUrl(session.url) }, [session.id, session.url])
  useEffect(() => {
    if (!full) return undefined
    const leave = (e) => { if (e.key === 'Escape' && e.target.tagName !== 'INPUT' && !e.target.classList.contains('dbw-stage')) setFull(false) }
    window.addEventListener('keydown', leave)
    return () => window.removeEventListener('keydown', leave)
  }, [full])
  const act = async (work) => {
    try { await work(); onError(''); onChanged(); void readTabs() } catch (err) { onError(err.message) }
  }
  const driving = session.wheel === 'owner'
  const stage = useRef(null)
  const field = useRef(null)
  const takeWheel = () => call('wheel', { id: session.id, who: 'owner' })
  // Typing an address while watching takes the wheel first, so the owner never races the agent; then
  // the keyboard goes back to the page, as in any browser.
  const go = () => act(async () => {
    if (!driving) await takeWheel()
    await call('navigate', { id: session.id, url: address(url) })
    stage.current?.focus({ preventScroll: true })
  })
  // A page the owner just opened takes their keystrokes straight away.
  useEffect(() => { if (driving && session.agentAt === 0) stage.current?.focus({ preventScroll: true }) }, [session.id])
  const step = action => act(async () => { if (!driving) await takeWheel(); await call('history', { id: session.id, action }) })
  const onShortcut = (action) => {
    if (action !== 'address') return void step(action)
    field.current?.focus()
    field.current?.select()
  }
  const loggingIn = session.profile !== null && login && login.status === 'in-progress'
  const nav = (action, label, Icon) => h(Button, {
    variant: 'ghost', size: 'sm', type: 'button', 'aria-label': label, title: label, icon: h(Icon, null), onClick: () => void step(action),
  })
  const fullLabel = full ? 'Leave full screen' : 'Full screen'
  const busy = agentActive(session)
  return h('section', { className: 'dbw-viewer' + (full ? ' dbw-full' : ''), 'data-fill': fill && !full ? 'true' : undefined, 'aria-label': 'Live view' },
    h('form', { className: 'dbw-bar', onSubmit: (e) => { e.preventDefault(); void go() } },
      h('div', { className: 'dbw-nav' },
        nav('back', 'Back', IconChevronLeftOutlineRegular),
        nav('forward', 'Forward', IconChevronRightOutlineRegular),
        nav('reload', 'Reload', IconRefreshOutlineRegular)),
      h('div', { className: 'dbw-url' }, h(Input, {
        ref: field, value: url, onChange: e => setUrl(e.target.value), onFocus: e => e.target.select(), 'aria-label': 'Page address', icon: h(IconGlobeOutlineRegular, { size: 16 }),
        inputMode: 'url', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, enterKeyHint: 'go',
      })),
      h(Button, {
        variant: 'ghost', size: 'sm', type: 'button', 'aria-label': fullLabel, title: fullLabel,
        icon: h(full ? IconCloseOutlineRegular : IconFullscreenOutlineRegular, null), onClick: () => setFull(value => !value),
      }),
      full ? null : h(Button, {
        variant: 'ghost', size: 'sm', type: 'button', 'aria-label': 'Close this browser session', title: 'Close this browser session',
        icon: h(IconCloseOutlineRegular, null), onClick: () => void act(() => call('close', { id: session.id })),
      })),
    tabs.length > 1 ? h('div', { className: 'dbw-tabs', role: 'tablist', 'aria-label': 'Tabs in this session' },
      tabs.map(tab => h('button', {
        key: tab.index, type: 'button', role: 'tab', className: 'dbw-tab', 'aria-selected': tab.active, title: tab.url,
        onClick: () => void act(() => call('tab', { id: session.id, index: tab.index })),
      }, tab.title || place(tab.url)))) : null,
    h(LiveView, { key: session.id, session, onChanged, fill: fill || full, stageRef: stage, onShortcut }),
    // A page the owner opened and no agent touched is just their browser: no status bar.
    session.agentAt === 0 && !loggingIn ? null : h('div', { className: 'dbw-status', role: 'status' },
      h(StateDot, { state: driving ? 'warning' : busy ? 'ongoing' : 'idle', size: busy && !driving ? 12 : 8 }),
      h('span', null, loggingIn
        ? 'Log in on the page, then press the button.'
        : driving ? 'You have the page. The agent waits until you hand it back.'
          : (busy ? 'Agent is browsing · ' + ago(session.agentAt) : 'Agent idle · last step ' + ago(session.agentAt)) + ' · click the page to take over'),
      loggingIn
        ? h(Button, { variant: 'primary', size: 'sm', type: 'button', onClick: () => void act(() => call('login/done', { profile: session.profile })) }, 'I\'m logged in')
        : driving ? h(Button, { variant: 'outline', size: 'sm', type: 'button', onClick: () => void act(() => call('wheel', { id: session.id, who: 'agent' })) }, 'Hand back') : null))
}

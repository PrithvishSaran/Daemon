// Your computers: one page that shows what daemon may use on the owner's own machines (their
// offered folders, their own Chrome, the laptop browser) and the one step left for each, how to add
// another computer (Windows or Linux), plus the "My computer" entry in the chat box's + menu that
// puts a folder or browser into the message and picks which computer the chat works on.
const COMPUTER_PAGE = 'daemon-computer'
const INSPECT_URL = 'chrome://inspect/#remote-debugging'
const PLATFORM_WORDS = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }
const platformWords = p => PLATFORM_WORDS[p] || p || ''
// The site link's command line, in that computer's own shell.
const siteCli = platform => (platform === 'win32' || !platform ? 'node site-link\\src\\cli.ts' : 'node site-link/src/cli.ts')

/**
 * The owner's computers as the app shows them: daemon's own computer first when it is one the owner
 * sits at (daemon installed on their PC, or Chrome already shared there; never a server), then every
 * linked one. `here` comes from the browser service's computer view.
 */
function ownerComputers(view, here) {
  const own = view.machines.find(m => m.local)
  const remote = view.machines.filter(m => !m.local)
  const mine = own && here && (here.shared || here.desktop)
    ? [{ ...own, here: true, linked: true, usable: here.shared, state: here.shared ? 'daemon runs here · Chrome shared' : 'daemon runs here · Chrome not shared yet' }]
    : []
  return [...mine, ...remote.map(m => ({ ...m, usable: m.linked }))]
}

/**
 * Folders on daemon's own computer that work may use (Policy tickets.attachRoots), only when that
 * computer is the owner's (on a server they are server paths, reached by naming them in a chat).
 */
function hereFolders(view, here) {
  const own = view.machines.find(m => m.local)
  if (!own || !here || !(here.shared || here.desktop)) return []
  return (view.roots || []).map(path => ({ machine: own ? own.name : 'this computer', name: path.split(/[\\/]/).filter(Boolean).pop() || path, path, access: 'write', here: true }))
}

STYLES.push(`
.dmk-steps { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.dmk-step { display: flex; gap: 10px; padding: 10px 8px; border-radius: var(--dsw-radius-sm); }
.dmk-step > .dmp-row-dot { padding-top: 2px; }
.dmk-step-main { display: flex; flex-direction: column; gap: 6px; flex: 1; min-width: 0; }
.dmk-step-title { font-weight: 500; }
.dmk-cmd { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 6px 6px 6px 10px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-interactive-bg-hover); font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 12px; line-height: 18px; }
.dmk-cmd code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; }
.dmk-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dmk-code { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 15px; letter-spacing: 0.08em; }
`)

/** The browser service's view of Chrome on the owner's machine: `{ own, local }` in words. */
async function browserApi(path, body) {
  const res = await fetch('/api/daemon-browser/' + path, {
    credentials: 'same-origin', signal: AbortSignal.timeout(body ? 100000 : 10000),
    ...body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {},
  })
  const value = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(value.error || ('HTTP ' + res.status))
  return value
}

const isOn = status => typeof status === 'string' && status.startsWith('connected')
const notShared = status => typeof status === 'string' && /not shared Chrome/.test(status)

function Command({ text }) {
  const [copied, setCopied] = useState(false)
  const copy = () => navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {})
  return h('div', { className: 'dmk-cmd' }, h('code', null, text),
    h(Button, { variant: 'ghost', size: 'sm', onClick: copy, icon: h(IconCopyOutlineRegular, { size: 14 }) }, copied ? 'Copied' : 'Copy'))
}

function Step({ done, title, children }) {
  return h('li', { className: 'dmk-step' },
    h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: done ? 'done' : 'warning', size: 8 })),
    h('div', { className: 'dmk-step-main' }, h('span', { className: 'dmk-step-title' }, title), done ? null : children))
}

/**
 * What only daemon on an always-on server has (`server` from the browser service), each with whether
 * this install has it, so a PC install says up front what it goes without instead of failing later.
 */
const SERVER_FEATURES = [
  { key: 'link', title: 'Other computers', on: 'Other computers can link to daemon (Add a computer above).', off: 'Needs an address other computers can reach: daemon on a server, or a tunnel to this one, and brain.link in install.yaml. Until then daemon works on this computer alone.' },
  { key: 'cloudChrome', title: 'Cloud Chrome', on: 'An always-on Chrome on the server, in the chat\'s Browser tab, that keeps working while your computers sleep.', off: 'Linux servers only (packages/browser/cloud-chrome/install.sh). Here agents use your own Chrome and the laptop browser above.' },
  { key: 'desk', title: 'In-app browser', on: 'A browser on the server\'s virtual display that you can click and type in from the app.', off: 'Linux servers with a virtual display only. Here agents use your own Chrome, or a private browser with no window.' },
  { key: 'workerAccount', title: 'Separate worker account', on: 'Workers run under their own account and cannot read your files or sign-ins.', off: 'Workers run as you. An administrator can give them their own account once (hands-daemon/scripts/install-hands), as on the server.' },
]

/** What a PC install always goes without, whatever it has set up: these follow from the machine itself. */
const PC_LIMITS = [
  { key: 'always', title: 'Runs around the clock', off: 'Campaigns, routines, watches and nightly learning run only while this computer is on and daemon is running; a routine due while it sleeps does not fire then. Run daemon autostart on to start daemon when you log in.' },
  { key: 'reach', title: 'Use daemon from your phone', off: 'Opening the app from another network needs daemon on a server, or a tunnel you set up to this computer.' },
]

function ServerFeatures({ server, pc }) {
  const rows = [
    ...SERVER_FEATURES.map(f => ({ key: f.key, title: f.title, on: server[f.key], text: server[f.key] ? f.on : f.off })),
    ...pc ? PC_LIMITS.map(f => ({ key: f.key, title: f.title, on: false, text: f.off })) : [],
  ]
  const missing = rows.filter(r => !r.on).length
  return h(Panel, { title: 'Server-only features', count: missing > 0 ? missing + ' off' : undefined, hint: pc ? 'daemon is running on your own computer. These need it on an always-on server (like a VPS install); everything else works the same here.' : 'These need daemon on an always-on server.' },
    rows.map(r => h('div', { className: 'dmp-row', key: r.key },
      h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: r.on ? 'done' : 'idle', size: 8 })),
      h('div', { className: 'dmp-row-main' },
        h('div', { className: 'dmp-row-title' }, h('span', null, r.title), r.on ? null : h('span', { className: 'dmp-chip' }, 'Server only')),
        h('span', { className: 'dmp-row-meta' }, r.text)))))
}

/** "Add a computer": a one-time code and the command to type on it, for Windows and for Linux. */
function AddComputer({ server }) {
  const [made, setMade] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const make = async () => {
    setBusy(true)
    setError('')
    try {
      const r = await api('pair', { method: 'POST', body: JSON.stringify({}) })
      if (r.refused) setError(r.refused); else setMade(r)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  if (server && !server.link) {
    return h('div', { className: 'dmk-step-main', style: { marginTop: 12 } },
      h('div', { className: 'dmk-actions' },
        h(Button, { variant: 'outline', size: 'sm', disabled: true }, 'Add a computer'),
        h('span', { className: 'dmp-chip' }, 'Server only'),
        h('span', { className: 'dmp-row-meta' }, 'Linking other computers needs daemon on a server (see Server-only features below).')))
  }
  return h('div', { className: 'dmk-step-main', style: { marginTop: 12 } },
    made === null
      ? h('div', { className: 'dmk-actions' },
        h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: () => void make() }, busy ? 'Making a code…' : 'Add a computer'),
        h('span', { className: 'dmp-row-meta' }, error || 'Windows or Linux. Whoever sits at it runs one command; it joins under its own name.'))
      : h(React.Fragment, null,
        h('span', { className: 'dmp-row-meta' }, 'Code ', h('b', { className: 'dmk-code' }, made.code), ', for ' + made.minutes + ' minutes, once. On the computer, in its daemon folder, run the line for its system:'),
        h('span', { className: 'dmp-row-meta' }, 'Windows'), h(Command, { text: made.windows }),
        h('span', { className: 'dmp-row-meta' }, 'Linux'), h(Command, { text: made.linux }),
        h('span', { className: 'dmp-row-meta' }, 'First time on that computer, an administrator installs daemon\'s worker account once: ' + made.install + '. It shows up above when it links; rename it in a chat with /site rename OLD NEW.'),
        h('div', { className: 'dmk-actions' }, h(Button, { variant: 'ghost', size: 'sm', onClick: () => setMade(null) }, 'Done'))))
}

function ComputerPage() {
  const { data: view, error, reload } = usePoll('machines', 10000)
  const [picked, setPicked] = useState(null)
  const [chrome, setChrome] = useState(null)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState({ text: '', tone: '' })
  const readChrome = useCallback(() => browserApi('computer' + (picked ? '?machine=' + encodeURIComponent(picked) : '')).then(setChrome, err => setNote({ text: err.message, tone: 'err' })), [picked])
  useEffect(() => { void readChrome() }, [readChrome])
  if (!view) return h(Skeleton, { title: 'Your computers', error })
  const computers = ownerComputers(view, chrome && chrome.here)
  const linked = computers.filter(m => m.linked)
  // The computer the Chrome steps are about: the one picked, else the browser service's first.
  const shown = linked.find(m => m.name === (picked || (chrome && chrome.machine))) || linked[0] || computers[0] || null
  const name = shown ? shown.name : 'your computer'
  const cli = siteCli(shown && shown.platform)
  const check = async (which) => {
    setBusy(which)
    setNote({ text: which === 'own' ? 'Connecting. If Chrome on ' + name + ' asks "Allow remote debugging?", click Allow.' : 'Starting the laptop browser on ' + name + '…', tone: '' })
    try {
      const next = await browserApi('computer/check', { which, machine: shown ? shown.name : '' })
      setChrome(next)
      setNote(isOn(next[which]) ? { text: 'Connected. Agents in your chats on ' + name + ' can use it now.', tone: '' } : { text: next[which].replace(/^not available: /, ''), tone: 'err' })
    } catch (err) { setNote({ text: err.message, tone: 'err' }) } finally { setBusy('') }
  }
  const own = chrome ? chrome.own : ''
  const local = chrome ? chrome.local : ''
  // On daemon's own computer the flag is read directly; elsewhere it is known only once daemon has tried.
  const shared = shown && shown.here ? shown.usable : chrome !== null && [own, local].some(s => s !== 'not used yet') && !notShared(own) && !notShared(local)
  const folders = [...hereFolders(view, chrome && chrome.here), ...linked.filter(m => !m.here).flatMap(m => m.folders.map(f => ({ ...f, machine: m.name, platform: m.platform })))]

  return h(Page, { title: 'Your computers', sub: 'What daemon may use on your own machines: their folders, your Chrome, and a browser of its own for automations. Each chat works on one computer; with several, daemon asks which.', at: view.at, onRefresh: () => { void reload(); void readChrome() } },
    h(Note, { note }),
    h(Panel, { title: 'Computers', count: computers.length || undefined, hint: 'The computer daemon runs on (when it is yours) and every computer linked to it. Several can work at once, each chat on its own.' },
      computers.length === 0
        ? h(Empty, null, 'No computer is linked yet.')
        : computers.map(m => h('div', { className: 'dmp-row', key: m.name },
          h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: m.usable ? 'done' : m.linked ? 'warning' : 'idle', size: 8 })),
          h('div', { className: 'dmp-row-main' },
            h('div', { className: 'dmp-row-title' }, h('span', null, m.name), m.platform ? h('span', { className: 'dmp-meta' }, platformWords(m.platform)) : null),
            h('span', { className: 'dmp-row-meta' }, m.state + (m.folders.length > 0 ? ' · ' + m.folders.length + ' folder' + (m.folders.length === 1 ? '' : 's') : ''))),
          linked.length > 1 && m.linked
            ? h('span', { className: 'dmp-row-side' }, shown && shown.name === m.name
              ? h('span', { className: 'dmp-chip' }, 'Chrome steps below')
              : h(Button, { variant: 'ghost', size: 'sm', onClick: () => setPicked(m.name) }, 'Set up Chrome'))
            : null)),
      h(AddComputer, { server: chrome && chrome.server })),
    h(Panel, { title: linked.length > 1 ? 'Chrome on ' + name : 'Chrome', hint: 'Agents in your chats work in your own Chrome while you watch: they pick the tab that fits or open a new one. Automations use the laptop browser, a separate Chrome with daemon\'s own profile.' },
      h('ol', { className: 'dmk-steps' },
        h(Step, { done: shared, title: 'Allow it on ' + name },
          h('span', { className: 'dmp-row-meta' }, (shown && shown.here ? 'In a terminal on ' + name : 'In the daemon folder on ' + name) + ', run this once (add --background to let background work use your Chrome too):'),
          h(Command, { text: (shown && shown.here ? 'daemon' : cli) + ' chrome on' })),
        h(Step, { done: isOn(own), title: 'Connect your Chrome' },
          h('span', { className: 'dmp-row-meta' }, 'In Chrome on ' + name + ', open this address and switch remote debugging on. Then press Connect and click Allow when Chrome asks.'),
          h(Command, { text: INSPECT_URL }),
          h('div', { className: 'dmk-actions' },
            h(Button, { variant: 'primary', size: 'sm', disabled: busy !== '' || !shown || !shown.usable, onClick: () => void check('own') }, busy === 'own' ? 'Waiting for Allow…' : 'Connect'),
            own && !isOn(own) && own !== 'not used yet' ? h('span', { className: 'dmp-row-meta' }, own.replace(/^not available: /, '')) : null)),
        h(Step, { done: isOn(local), title: 'Laptop browser (optional)' },
          h('span', { className: 'dmp-row-meta' }, 'Nothing to switch on: daemon starts it on ' + name + ' when an automation needs a browser. Try it now:'),
          h('div', { className: 'dmk-actions' },
            h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '' || !shown || !shown.usable, onClick: () => void check('local') }, busy === 'local' ? 'Starting…' : 'Start it'),
            local && !isOn(local) && local !== 'not used yet' ? h('span', { className: 'dmp-row-meta' }, local.replace(/^not available: /, '')) : null)))),
    h(Panel, { title: 'Folders', count: folders.length, hint: 'Folders your computers offer. Pick one from the + in the chat box (My computer) and daemon works there, on that machine.' },
      folders.length === 0 ? h(Empty, null, 'No folders offered yet.') : folders.map(f => h('div', { className: 'dmp-row', key: f.machine + f.name },
        h('span', { className: 'dmp-row-dot' }, h(IconFolderOpenOutlineRegular, { size: 16 })),
        h('div', { className: 'dmp-row-main' },
          h('div', { className: 'dmp-row-title' }, h('span', { className: 'dmp-chip' }, f.machine + ':' + f.name), h('span', { className: 'dmp-meta' }, f.access === 'write' ? 'changes in place allowed' : 'works on a copy')),
          h('span', { className: 'dmp-row-meta' }, f.path)),
        h('span', { className: 'dmp-row-side' }, h(Button, { variant: 'outline', size: 'sm', onClick: () => startChat(undefined, folderPrompt(f)) }, 'New chat here')))),
      shown && shown.here
        // daemon's own computer has no site link to offer through: its folders are the ones its settings allow.
        ? h('div', { className: 'dmk-step-main', style: { marginTop: 12 } },
          h('span', { className: 'dmp-row-meta' }, 'Folders on ' + name + ' (where daemon runs) are the ones its settings allow work in (tickets.attachRoots). Ask daemon in a chat to add one.'))
        : h('div', { className: 'dmk-step-main', style: { marginTop: 12 } },
          h('span', { className: 'dmp-row-meta' }, 'Offer another folder: run this on ' + name + ' (add --write to allow changes in place):'),
          h(Command, { text: cli + ' offer <folder> as <name>' }))),
    chrome && chrome.server ? h(ServerFeatures, { server: chrome.server, pc: !!(chrome.here && chrome.here.desktop) }) : null)
}

// A folder on a linked computer is named <machine>:<folder>; one on daemon's own computer by its path.
const folderPrompt = f => (f.here ? 'Work in ' + f.path + ' (on ' + f.machine + '): ' : 'Work in ' + f.machine + ':' + f.name + ' (on my computer): ')

/** Replaces the chat box's text in `sessionId`'s chat with `text`. */
function setDraft(sessions, sessionId, text) {
  const scope = sessions.scope(sessionId)
  const conversation = scope && scope.get('conversation')
  if (conversation) conversation.input.for(scope).setDraft(text)
}

/** The + menu's "My computer": folders the computer offers, its browsers, and the setup page. */
function registerComputerMenu(ctx) {
  ctx.inject(['commandUi', 'layout'], (scope) => {
    const sessions = ctx.sessions
    const layout = scope.get('layout')
    const group = (name, label) => ({ name, label })
    scope.effect(() => scope.get('commandUi').register({
      name: 'computer',
      label: () => 'My computer',
      description: () => 'Work in a folder or in Chrome on your computer',
      icon: IconFolderOpenOutlineRegular,
      available: () => true,
      ui: {
        kind: 'popupSelect',
        searchLabels: () => ({ placeholder: 'Find a folder', empty: 'Nothing on your computer yet', noResults: 'No folder by that name' }),
        options: async () => {
          const [view, chrome] = await Promise.all([api('machines').catch(() => ({ machines: [] })), browserApi('computer').catch(() => null)])
          const linked = ownerComputers(view, chrome && chrome.here).filter(m => m.usable)
          const here = hereFolders(view, chrome && chrome.here).map((f, i) => ({ id: 'here:' + i, label: f.machine + ': ' + f.name, detail: f.path + ' · on this computer', group: group('folders', 'Folders'), folder: f }))
          const folders = linked.filter(m => !m.here).flatMap(m => m.folders.map(f => ({
            id: 'folder:' + m.name + ':' + f.name, label: m.name + ':' + f.name, detail: f.access === 'write' ? f.path + ' · changes in place' : f.path + ' · on a copy', group: group('folders', 'Folders'),
          })))
          // With several computers, the chat can be pointed at one; its agents then work only there.
          const computers = linked.length > 1 ? linked.map(m => ({
            id: 'machine:' + m.name, label: 'Use ' + m.name + ' in this chat', detail: [platformWords(m.platform), m.here ? 'daemon runs here' : m.folders.length + ' folder' + (m.folders.length === 1 ? '' : 's')].filter(Boolean).join(' · '), group: group('computers', 'Computers'),
          })) : []
          const words = s => (s ? s.replace(/^not available: /, '') : 'not checked')
          return [
            ...computers,
            ...here,
            ...folders,
            { id: 'browser:own', label: 'Your Chrome', detail: words(chrome && chrome.own), group: group('browsers', 'Browsers') },
            { id: 'browser:local', label: 'Laptop browser', detail: words(chrome && chrome.local), group: group('browsers', 'Browsers') },
            { id: 'setup', label: 'Set up your computer…', detail: 'Folders, Chrome, and the one step left for each', group: group('setup', 'Setup') },
          ]
        },
        onSelect: (option, session) => {
          if (option.id === 'setup') return layout.selectPanel(COMPUTER_PAGE)
          if (option.id === 'browser:own') return setDraft(sessions, session.sessionId, 'In my own Chrome: ')
          if (option.id === 'browser:local') return setDraft(sessions, session.sessionId, 'In the laptop browser: ')
          if (option.folder) return setDraft(sessions, session.sessionId, folderPrompt(option.folder))
          const [kind, machine, folder] = option.id.split(':')
          // The chat follows the computer picked here (its browser too), until another is picked.
          void browserApi('chat-machine', { chat: session.sessionId, machine }).catch(() => {})
          setDraft(sessions, session.sessionId, kind === 'machine' ? 'On ' + machine + ': ' : folderPrompt({ machine, name: folder }))
        },
      },
    }), 'daemon-console: My computer in the + menu')
  })
}

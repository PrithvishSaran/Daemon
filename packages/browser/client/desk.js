// The Browser tab of a chat's side panel: daemon's in-app browser, a real Chromium on the server shown
// by noVNC (a ready-made VNC viewer) with full mouse, keyboard and scrolling. Agents in the owner's
// chats work in it when the owner's own Chrome is not available. The bar above it sets the resolution
// (the panel's own pixels, or a fixed size scaled to fit), the frame rate and the picture quality.
// `watchDesk` opens the tab when an agent in the chat on screen starts working there.
const PANEL_KIND = 'daemonBrowser'
const PANEL_ID = '@daemon/browser/panel'
const WATCH_EVERY_MS = 3000
const VIEW_KEY = 'daemon-browser:desk-view'
const FIT_SETTLE_MS = 600
/** noVNC's picture settings: JPEG quality 0–9 and compression 0–9. */
const QUALITY = { sharp: { quality: 9, compression: 0 }, balanced: { quality: 6, compression: 2 }, light: { quality: 3, compression: 9 } }

STYLES.push(`
.dbw-desk { box-sizing: border-box; display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.dbw-desk iframe { flex: 1; min-height: 0; width: 100%; border: 0; background: #000; }
.dbw-desk-bar { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; padding: 6px 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dbw-desk-bar label { display: inline-flex; align-items: center; gap: 6px; }
.dbw-desk-bar select { height: 24px; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; }
.dbw-desk-bar button { height: 24px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer; }
.dbw-cloud { position: relative; flex: 1; min-height: 0; overflow: hidden; background: #000; }
.dbw-cloud iframe { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
.dbw-desk-empty { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 14px; max-width: 420px; width: 100%; box-sizing: border-box; margin: 0 auto; padding: 24px; }
.dbw-desk-empty h2 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; }
`)

function readView() {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}')
    return { mode: typeof v.mode === 'string' ? v.mode : 'fit', quality: QUALITY[v.quality] ? v.quality : 'balanced' }
  } catch { return { mode: 'fit', quality: 'balanced' } }
}
function saveView(view) {
  try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)) } catch {}
}

/** noVNC's own page, told how to reach the desk; settings ride in the hash so they never reach a server log. */
function viewerUrl(desk, view) {
  const q = QUALITY[view.quality]
  const settings = {
    autoconnect: 'true', reconnect: 'true', path: 'vnc/websockify', show_dot: 'true', password: desk.password,
    // Fit: the screen is resized to the panel, one screen pixel per panel pixel. A fixed size is scaled to fit.
    resize: view.mode === 'fit' ? 'remote' : 'scale', quality: q.quality, compression: q.compression,
  }
  return '/vnc/vnc.html#' + Object.entries(settings).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&')
}

function useDesk() {
  const [desk, setDesk] = useState(null)
  const [error, setError] = useState('')
  const reload = useCallback(async () => {
    try { setDesk(await call('desk')); setError('') } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => {
    void reload()
    const timer = setInterval(reload, STATE_EVERY_MS)
    return () => clearInterval(timer)
  }, [reload])
  return { desk, error, setError, setDesk }
}

/** In fit mode, tells the service the panel's size once it settles, so Chromium's window fills the screen. */
function useFit(frame, active, src) {
  useEffect(() => {
    const el = frame.current
    if (!active || !el || typeof ResizeObserver === 'undefined') return
    let timer
    const send = () => void call('desk/fit', { width: el.clientWidth, height: el.clientHeight }).catch(() => {})
    const observer = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(send, FIT_SETTLE_MS) })
    observer.observe(el)
    // noVNC resizes the screen once it has connected; the first fit follows it.
    timer = setTimeout(send, FIT_SETTLE_MS * 3)
    return () => { observer.disconnect(); clearTimeout(timer) }
  // A new viewer (a restarted desk) fits again.
  }, [frame, active, src])
}

function DeskBar({ desk, view, setView, onError, setDesk }) {
  const choose = async (next, body) => {
    setView(next)
    saveView(next)
    if (!body) return
    try { setDesk(await call('desk/display', body)) } catch (err) { onError(err.message) }
  }
  return h('div', { className: 'dbw-desk-bar', role: 'group', 'aria-label': 'Browser display' },
    h('label', null, 'Resolution',
      h('select', { value: view.mode, onChange: e => void choose({ ...view, mode: e.target.value }, e.target.value === 'fit' ? null : { mode: e.target.value }) },
        h('option', { value: 'fit' }, 'Fit panel'),
        desk.modes.map(m => h('option', { key: m, value: m }, m.replace('x', ' × '))))),
    h('label', null, 'FPS',
      h('select', { value: String(desk.fps), title: 'Changing it restarts the browser on the same page', onChange: e => void choose(view, { fps: Number(e.target.value) }) },
        desk.frameRates.map(f => h('option', { key: f, value: String(f) }, String(f))))),
    h('label', null, 'Quality',
      h('select', { value: view.quality, onChange: e => void choose({ ...view, quality: e.target.value }, null) },
        h('option', { value: 'sharp' }, 'Sharp'), h('option', { value: 'balanced' }, 'Balanced'), h('option', { value: 'light' }, 'Light'))))
}

/** Frame rates the cloud Chrome's stream offers (owner: 60 is enough; 30 is the floor). */
const CLOUD_RATES = [30, 45, 60]
const CLOUD_RATE_KEY = 'daemon-browser:cloud-fps'

function readCloudRate() {
  try {
    const rate = Number(localStorage.getItem(CLOUD_RATE_KEY))
    return CLOUD_RATES.includes(rate) ? rate : 45
  } catch { return 45 }
}

/** neko's own buttons that daemon's bar replaces or does itself (the screen size; control, `useNekoControl`). */
const NEKO_HIDDEN = '[aria-label="Fullscreen"], [aria-label="Screen resolution"], [aria-label="Picture-in-Picture"], [aria-label="Request Controls"], [aria-label="Release Controls"] { display: none !important; }'
/** Where neko's client keeps its sign-in token: this app's own origin, so the panel can read it. */
const NEKO_TOKEN_KEY = 'neko_session'
const NEKO_TOKEN_WAIT_MS = 10_000

const readNekoToken = () => { try { return localStorage.getItem(NEKO_TOKEN_KEY) } catch { return null } }

/**
 * Gives the owner control of the cloud Chrome when the panel loads and whenever they press in it. neko
 * gives mouse and keyboard to one session, and its Request Controls only asks that session to let go, so
 * a forgotten tab or another device that held it left the button doing nothing. Every viewer signs in as
 * an admin, which may take control outright. The token this frame signed in with is the one that shows
 * up in storage after it loads.
 */
function useNekoControl(path) {
  const [before] = useState(readNekoToken)
  const token = useRef(null)
  const own = useRef(null)
  const take = useCallback(async () => {
    if (token.current === null) return
    const headers = { authorization: 'Bearer ' + token.current }
    try {
      if (own.current === null) own.current = (await (await fetch(path + 'api/whoami', { headers })).json()).id ?? null
      const control = await (await fetch(path + 'api/room/control', { headers })).json()
      if (control.host_id !== own.current) await fetch(path + 'api/room/control/take', { method: 'POST', headers })
    } catch {}
  }, [path])
  const onLoad = useCallback((e) => {
    try { e.currentTarget.contentDocument.addEventListener('pointerdown', () => void take(), true) } catch {}
    const until = Date.now() + NEKO_TOKEN_WAIT_MS
    const look = () => {
      const current = readNekoToken()
      if (current !== null && current !== before) {
        token.current = current
        own.current = null
        void take()
      } else if (Date.now() < until) setTimeout(look, 250)
    }
    look()
  }, [before, take])
  return onLoad
}

/**
 * Keeps the cloud Chrome's screen at the panel's own device pixels and the chosen frame rate, and
 * returns the CSS size that shows that screen one pixel per device pixel (the service rounds the screen
 * down to what the encoder takes, so the viewer is a few pixels smaller than the panel at most). The
 * screen is one for every viewer: whichever window the owner is using takes it back when it gets focus
 * or shows again.
 */
function useNativeScreen(box, rate) {
  const [shown, setShown] = useState(null)
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let timer
    let last = ''
    const send = () => {
      const dpr = window.devicePixelRatio || 1
      const view = { width: el.clientWidth, height: el.clientHeight, dpr, touch: window.matchMedia('(pointer: coarse)').matches }
      const key = view.width + 'x' + view.height + '@' + dpr + (view.touch ? 't' : '')
      if (view.width === 0 || view.height === 0 || key === last) return
      last = key
      call('desk/fit', { ...view, rate, cloud: true })
        .then((res) => { if (res.screen) setShown({ width: res.screen.width / dpr, height: res.screen.height / dpr }) })
        .catch(() => { last = '' })
    }
    const later = () => { clearTimeout(timer); timer = setTimeout(send, FIT_SETTLE_MS) }
    const claim = () => { if (document.visibilityState === 'visible') { last = ''; later() } }
    const observer = new ResizeObserver(later)
    observer.observe(el)
    // Moving the window to another screen or zooming the app changes the pixel ratio, not the panel's size.
    window.addEventListener('resize', later)
    window.addEventListener('focus', claim)
    document.addEventListener('visibilitychange', claim)
    later()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', later)
      window.removeEventListener('focus', claim)
      document.removeEventListener('visibilitychange', claim)
      clearTimeout(timer)
    }
  }, [box, rate])
  return shown
}

/** neko's own client for the cloud Chrome, signed in as the owner (`embed`: without its side menus). */
function CloudPane({ cloud }) {
  const box = useRef(null)
  const [rate, setRate] = useState(readCloudRate)
  const shown = useNativeScreen(box, rate)
  const choose = (value) => {
    setRate(value)
    try { localStorage.setItem(CLOUD_RATE_KEY, String(value)) } catch {}
  }
  const control = useNekoControl(cloud.path)
  const onLoad = (e) => {
    try {
      const doc = e.currentTarget.contentDocument
      const style = doc.createElement('style')
      style.textContent = NEKO_HIDDEN
      doc.head.appendChild(style)
    } catch {}
    control(e)
  }
  const src = cloud.path + '?embed=1&usr=owner&pwd=' + encodeURIComponent(cloud.password)
  return h('div', { className: 'dbw-desk' },
    h('div', { className: 'dbw-desk-bar' }, h('span', null, 'Chrome'),
      h('label', null, 'FPS',
        h('select', { value: String(rate), title: 'Fewer frames use less of the server', onChange: e => choose(Number(e.target.value)) },
          CLOUD_RATES.map(r => h('option', { key: r, value: String(r) }, String(r))))),
      h('span', { style: { flex: 1 } }),
      document.fullscreenEnabled ? h('button', { type: 'button', onClick: () => void box.current?.requestFullscreen().catch(() => {}) }, 'Full screen') : null,
      h('a', { href: src, target: '_blank', rel: 'noopener', style: { color: 'inherit' } }, 'New tab')),
    h('div', { className: 'dbw-cloud', ref: box },
      h('iframe', {
        key: src, src, title: 'Chrome', onLoad,
        allow: 'autoplay; clipboard-read; clipboard-write; fullscreen',
        style: shown === null ? undefined : { width: shown.width + 'px', height: shown.height + 'px' },
      })))
}

function DeskPane({ sessionId }) {
  const { desk, error, setError, setDesk } = useDesk()
  const [busy, setBusy] = useState(false)
  const [view, setView] = useState(readView)
  const frame = useRef(null)
  const src = desk && desk.running && desk.password ? viewerUrl(desk, view) : null
  useFit(frame, src !== null && view.mode === 'fit', src)
  const open = async (url) => {
    setBusy(true)
    try { setDesk(await call('desk/open', { url, chat: sessionId })); setError('') } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  if (desk && desk.cloud) return h(CloudPane, { cloud: desk.cloud })
  if (src) {
    return h('div', { className: 'dbw-desk' },
      h(DeskBar, { desk, view, setView, onError: setError, setDesk }),
      error ? h('p', { className: 'dbw-error', role: 'alert', style: { margin: '4px 8px' } }, error) : null,
      h('iframe', { key: src, ref: frame, src, title: 'Browser', allow: 'clipboard-read; clipboard-write' }))
  }
  return h('div', { className: 'dbw-desk' }, h('div', { className: 'dbw-desk-empty' },
    h('h2', null, h(IconGlobeOutlineRegular, { size: 18 }), 'Browser'),
    desk && !desk.available
      ? h('p', { className: 'dbw-meta' }, h('span', { className: 'dbw-chip' }, 'Server only'), ' The in-app browser needs daemon on a Linux server with a virtual display, which this install does not have. Agents use your own Chrome (set it up on the Computer page) or a private browser with no window.')
      : h('p', { className: 'dbw-meta' }, 'A real browser on daemon\'s server. Agents in this chat work here when your own Chrome is not shared, and you can click and type in it like any browser.'),
    desk && desk.available ? h(GoBar, { placeholder: 'Search or type an address', label: busy ? 'Opening' : 'Open', busyLabel: 'Opening', onOpen: open }) : null,
    error ? h('p', { className: 'dbw-error', role: 'alert' }, error) : null))
}

/** Opens the chat's Browser tab when an agent in the chat on screen starts working in the in-app browser. */
function watchDesk(sidebar) {
  let seen = 0
  let stopped = false
  const tick = async () => {
    const chat = sidebar.mounted.getSnapshot()
    if (chat === undefined || document.visibilityState !== 'visible') return
    let desk
    try { desk = await call('desk') } catch { return }
    // The cloud Chrome when the server has one, else the in-app display.
    const work = desk.cloud ? { live: true, chat: desk.cloud.chat, at: desk.cloud.agentAt } : { live: desk.running, chat: desk.chat, at: desk.agentAt }
    if (stopped || sidebar.mounted.getSnapshot() !== chat || !work.live || work.chat !== chat || work.at <= seen) return
    const first = seen === 0
    seen = work.at
    // On the first read, only work that is still going on opens the tab.
    if (first && Date.now() - work.at > WATCH_EVERY_MS * 2) return
    const already = sidebar.tabsIn(chat).find(t => t.kind === PANEL_KIND)
    try {
      if (already) sidebar.focus(already.id)
      else sidebar.openTab(PANEL_KIND, {})
    } catch {
      // The chat left the screen between the read and the open.
    }
  }
  const timer = setInterval(() => void tick(), WATCH_EVERY_MS)
  return () => { stopped = true; clearInterval(timer) }
}

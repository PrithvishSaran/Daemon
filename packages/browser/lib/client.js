// GENERATED from client/*.js by scripts/build-client.ts: edit those files, then run
//   node packages/browser/scripts/build-client.ts
// Browser half of @daemon/browser in dsh's client bundle format (window.__ModuleLoader__.load + an
// injected require), so dsh loads it with no build of its own: the app's Browser page and the Browser tab
// of a chat's side panel (the in-app browser, shown by noVNC).
window.__ModuleLoader__.load({
  id: '@daemon/browser',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // ---- client/poll.js
    // Shared by both client bundles. A manual refresh supersedes a pending read.
    // Timer ticks skip busy pages and hidden tabs never keep polling the server.
    function pagePoll(read, apply, fail) {
      let active = false
      let request = null
      const cancel = () => {
        request?.abort()
        request = null
      }
      const reload = async () => {
        if (!active) return
        cancel()
        const current = new AbortController()
        request = current
        try {
          const value = await read(AbortSignal.any([current.signal, AbortSignal.timeout(10000)]))
          if (request === current) apply(value)
        } catch (err) {
          if (request === current) fail(err.message)
        } finally {
          if (request === current) request = null
        }
      }
      const tick = () => {
        if (document.hidden) cancel()
        else if (!request) void reload()
      }
      const start = ms => {
        active = true
        tick()
        const timer = ms ? setInterval(tick, ms) : null
        document.addEventListener('visibilitychange', tick)
        return () => {
          active = false
          cancel()
          clearInterval(timer)
          document.removeEventListener('visibilitychange', tick)
        }
      }
      return { start, reload, cancel }
    }

    function usePagePoll(read, ms) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const poll = useMemo(() => pagePoll(read, value => {
        setData(value)
        setError('')
      }, setError), [read])
      useEffect(() => poll.start(ms), [poll, ms])
      const replace = useCallback(value => { poll.cancel(); setData(value) }, [poll])
      return { data, error, setError, replace, reload: poll.reload }
    }

    // ---- client/base.js
    // Shared by the Browser page's parts: React and dsh's primitives, the service client,
    // the polled browser state, words for time and places, and the CSS every part adds to.
    const React = require('react')
    const {
      Button, Input, Tag, StateDot, IconGlobeOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular,
      IconRefreshOutlineRegular, IconFullscreenOutlineRegular, IconCloseOutlineRegular, IconPlusOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API = '/api/daemon-browser/'
    const STATE_EVERY_MS = 3000

    /** Every file adds its CSS here; register.js mounts it as one <style>. */
    const STYLES = []

    STYLES.push(`
    .dbw-panel { min-width: 0; padding: 14px 16px 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); }
    .dbw-panel h2 { margin: 0 0 8px; font-size: 13px; line-height: 20px; font-weight: 600; }
    .dbw-meta { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
    .dbw-chip { display: inline-block; padding: 0 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
    .dbw-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
    .dbw-acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .dbw-chip { display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 22px; white-space: nowrap; }
    .dbw-chip[data-tone="agent"] { color: var(--dsw-alias-brand-primary-new-colorprimary-new-color); }
    .dbw-go { display: flex; gap: 8px; align-items: center; }
    .dbw-go > :first-child { flex: 1; min-width: 0; }
    .dbw-go > :first-child > * { box-sizing: border-box; width: 100%; }
    `)

    async function call(path, body, signal) {
      const res = await fetch(API + path, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin', signal,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const value = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(value.error || ('HTTP ' + res.status))
      return value
    }

    /** The service's state (sessions, logins, the machine), read every few seconds while mounted. */
    function useBrowserState() {
      const read = useCallback(signal => call('state', undefined, signal), [])
      const { data: state, error, setError, reload } = usePagePoll(read, STATE_EVERY_MS)
      return { state, error, setError, reload }
    }

    function ago(ms) {
      const s = Math.max(0, (Date.now() - ms) / 1000)
      if (s < 10) return 'just now'
      if (s < 60) return Math.floor(s) + ' s ago'
      if (s < 3600) return Math.floor(s / 60) + ' min ago'
      return Math.floor(s / 3600) + ' h ago'
    }

    /** "github.com/login" from a full address; the address itself when it does not parse. */
    function place(url) {
      try {
        const u = new URL(url)
        if (u.protocol === 'about:') return 'Blank page'
        return u.host + (u.pathname === '/' ? '' : u.pathname)
      } catch { return url || 'Blank page' }
    }

    // Bing: Google answers searches from a datacenter address with its CAPTCHA.
    const SEARCH = 'https://www.bing.com/search?q='

    /** What was typed, as a page to open: an address as typed (a bare host gets https://), anything else a search. */
    function address(text) {
      const t = text.trim()
      if (t === '') return ''
      // "localhost:3000" has a colon but no scheme, so only a real "scheme://" (or about:blank) is kept as typed.
      if (/^([a-z][a-z0-9+.-]*:\/\/|about:)/i.test(t)) return t
      const host = /^(localhost|\d{1,3}(\.\d{1,3}){3}|[^\s/:]+\.[a-z]{2,})(:\d+)?(\/\S*)?$/i
      return host.test(t) ? 'https://' + t : SEARCH + encodeURIComponent(t)
    }

    /** Who a session works for, in a few words. */
    function owner(s) {
      if (s.profile) return 'Login: ' + s.profile
      if (s.scope.startsWith('ticket:')) return 'Background work'
      return s.agentAt > 0 ? 'Agent in a chat' : 'You'
    }

    /** Whether an agent is the one acting here right now (it ran a tool in the last half minute). */
    function agentActive(s) {
      return s.wheel === 'agent' && s.agentAt > 0 && Date.now() - s.agentAt < 30000
    }

    /** An address field and a Go button; `onOpen` gets the address. */
    function GoBar({ placeholder, label, busyLabel, onOpen }) {
      const [text, setText] = useState('')
      const [busy, setBusy] = useState(false)
      const submit = async (e) => {
        e.preventDefault()
        const url = address(text)
        if (url === '') return
        setBusy(true)
        try { await onOpen(url); setText('') } finally { setBusy(false) }
      }
      return h('form', { className: 'dbw-go', onSubmit: e => void submit(e) },
        h('div', null, h(Input, {
          value: text, onChange: e => setText(e.target.value), placeholder, 'aria-label': 'Search or address',
          inputMode: 'search', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, enterKeyHint: 'go',
        })),
        h(Button, { variant: 'primary', size: 'sm', type: 'submit', disabled: busy || text.trim() === '' }, busy ? busyLabel : label))
    }

    // ---- client/live-view.js
    // The live picture of one session: frames polled from the service, and the owner's mouse, touch and
    // keys sent back while they hold the wheel. Used by the Browser page.
    const MOVE_EVERY_MS = 60
    /** Finger travel, in screen pixels, that makes a touch a scroll instead of a tap. */
    const TAP_SLOP = 8
    /** Keys a phone keyboard sends as key presses rather than text. */
    const TYPED_KEYS = ['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']
    const BUTTONS = { 0: 'left', 1: 'middle', 2: 'right' }
    /** A panel being dragged wider sends one size when it settles, not one per frame. */
    const FIT_AFTER_MS = 300
    const REFIT_EVERY_MS = 2000
    /** The widths the service will lay a page out at (view.ts `FIT`); outside them the picture letterboxes by design. */
    const FIT_MIN_WIDTH = 480
    const FIT_MAX_WIDTH = 1600

    STYLES.push(`
    .dbw-stage { position: relative; aspect-ratio: 1280 / 800; overflow: hidden; border-radius: var(--dsw-radius-sm); background: #111214; outline: none; }
    .dbw-stage[data-fill="true"] { flex: 1; min-height: 0; aspect-ratio: auto; border-radius: 0; }
    .dbw-stage img { display: block; width: 100%; height: 100%; object-fit: contain; user-select: none; -webkit-user-drag: none; }
    .dbw-stage { touch-action: none; cursor: default; }
    .dbw-stage[data-driving="false"] { cursor: pointer; }
    .dbw-stage:focus-visible, .dbw-stage[data-driving="true"]:focus { box-shadow: inset 0 0 0 2px var(--dsw-alias-brand-primary-new-colorprimary-new-color); }
    .dbw-stage img { pointer-events: none; }
    @media (pointer: fine) { .dbw-type { display: none; } }
    .dbw-note { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; color: #c9ccd1; font-size: 13px; text-align: center; }
    .dbw-type { box-sizing: border-box; width: 100%; margin-top: 8px; padding: 8px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; font-size: 16px; line-height: 22px; }
    .dbw-type[data-fill="true"] { margin: 0; border-width: 0.5px 0 0; border-radius: 0; }
    `)

    /** Polls the service for frames while mounted and sends the owner's input back. */
    function LiveView({ session, onChanged, fill, stageRef, onShortcut }) {
      const [frame, setFrame] = useState(null)
      const [hidden, setHidden] = useState(() => document.hidden)
      useEffect(() => {
        const update = () => setHidden(document.hidden)
        document.addEventListener('visibilitychange', update)
        update()
        return () => document.removeEventListener('visibilitychange', update)
      }, [])
      const [closed, setClosed] = useState(false)
      const size = useRef({ width: 1280, height: 800 })
      const ownStage = useRef(null)
      const stage = stageRef || ownStage
      const refit = useRef(() => {})
      const lastMove = useRef(0)
      const touch = useRef(null)
      const driving = session.wheel === 'owner'

      useEffect(() => {
        if (hidden) return undefined
        let live = true
        let url = null
        const stop = new AbortController()
        setClosed(false)
        setFrame(null)
        const loop = async () => {
          let seq = 0
          while (live) {
            try {
              const res = await fetch(API + 'frame?id=' + session.id + '&after=' + seq, { credentials: 'same-origin', signal: stop.signal })
              if (res.status === 404) { setClosed(true); return }
              if (res.status !== 200) { if (res.status !== 204) await new Promise(r => setTimeout(r, 1000)); continue }
              seq = Number(res.headers.get('x-seq')) || seq
              size.current = { width: Number(res.headers.get('x-width')) || 1280, height: Number(res.headers.get('x-height')) || 800 }
              refit.current()
              const next = URL.createObjectURL(await res.blob())
              if (!live) { URL.revokeObjectURL(next); return }
              setFrame(next)
              if (url) URL.revokeObjectURL(url)
              url = next
            } catch {
              if (!live) return
              await new Promise(r => setTimeout(r, 1000))
            }
          }
        }
        void loop()
        return () => { live = false; stop.abort(); if (url) URL.revokeObjectURL(url) }
      }, [session.id, hidden])

      // Filling the stage (full screen), the page is laid out at the panel's size, as in a browser pane, instead of
      // a desktop-sized page shrunk to fit.
      useEffect(() => {
        if (!fill || typeof ResizeObserver === 'undefined') return undefined
        let timer
        let sent = ''
        // The size is read when the timer fires: a panel sliding open can settle without another resize event.
        // Any transition in the app ends up here too, so a size already sent is not sent again.
        const fit = (force) => {
          clearTimeout(timer)
          timer = setTimeout(() => {
            const box = stage.current.getBoundingClientRect()
            const [width, height] = [Math.round(box.width), Math.round(box.height)]
            if (width < 1 || height < 1 || (force !== true && sent === width + 'x' + height)) return
            sent = width + 'x' + height
            void call('resize', { id: session.id, width, height, force: force === true }).catch(() => { sent = '' })
          }, FIT_AFTER_MS)
        }
        const observer = new ResizeObserver(() => fit())
        observer.observe(stage.current)
        window.addEventListener('transitionend', fit)
        fit()
        // A picture that comes back a different width from the stage (a fit lost in a race) asks again, now and then.
        let asked = 0
        refit.current = () => {
          const want = Math.round(stage.current.getBoundingClientRect().width)
          const clamped = Math.min(FIT_MAX_WIDTH, Math.max(FIT_MIN_WIDTH, want))
          if (Math.abs(size.current.width - clamped) <= 2 || Date.now() - asked < REFIT_EVERY_MS) return
          asked = Date.now()
          fit(true)
        }
        return () => {
          clearTimeout(timer)
          observer.disconnect()
          window.removeEventListener('transitionend', fit)
          refit.current = () => {}
        }
      }, [fill, session.id])

      // Input is sent in order, after the owner has taken the wheel when that was needed.
      const queue = useRef(Promise.resolve())
      const taken = useRef(false)
      useEffect(() => { if (session.wheel === 'agent') taken.current = false }, [session.wheel])
      const send = useCallback((events) => {
        queue.current = queue.current.then(() => call('input', { id: session.id, events })).catch(() => {})
      }, [session.id])
      /** Like any browser, the page is the owner's the moment they click or type into it; agents wait. */
      const takeOver = () => {
        if (session.wheel === 'owner' || taken.current) return
        taken.current = true
        queue.current = queue.current.then(() => call('wheel', { id: session.id, who: 'owner' })).then(onChanged).catch(() => {})
      }

      /** The picture is letterboxed inside the stage, so a pointer position is mapped through its real box. */
      const point = (event) => {
        const box = stage.current.getBoundingClientRect()
        const scale = Math.min(box.width / size.current.width, box.height / size.current.height)
        const left = (box.width - size.current.width * scale) / 2
        const top = (box.height - size.current.height * scale) / 2
        return {
          x: Math.max(0, Math.min(size.current.width, (event.clientX - box.left - left) / scale)),
          y: Math.max(0, Math.min(size.current.height, (event.clientY - box.top - top) / scale)),
        }
      }

      /** Page pixels per screen pixel, so a finger's drag scrolls the page by the distance it moved. */
      const pageScale = () => {
        const box = stage.current.getBoundingClientRect()
        return 1 / Math.min(box.width / size.current.width, box.height / size.current.height)
      }
      const scrollBy = (held) => {
        if (held.dx === 0 && held.dy === 0) return
        const scale = pageScale()
        send([{ t: 'wheel', dx: held.dx * scale, dy: held.dy * scale }])
        held.dx = 0
        held.dy = 0
      }

      /** The browser keys a page should not get: they work the browser around it. */
      const shortcut = (e) => {
        const mod = e.ctrlKey || e.metaKey
        const key = e.key.toLowerCase()
        if (mod && key === 'l') return 'address'
        if ((mod && key === 'r') || e.key === 'F5') return 'reload'
        if (e.altKey && e.key === 'ArrowLeft') return 'back'
        if (e.altKey && e.key === 'ArrowRight') return 'forward'
        return null
      }

      // A finger taps (one click where it lifts) or drags (the page scrolls under it); a mouse drives directly.
      // Moving over the page sends nothing until the owner has the wheel, so watching never disturbs the agent.
      const handlers = {
        tabIndex: 0,
        onPointerMove: (e) => {
          const held = touch.current
          if (held !== null && held.id === e.pointerId) {
            if (!held.scrolling && Math.hypot(e.clientX - held.x, e.clientY - held.y) <= TAP_SLOP) return
            held.scrolling = true
            held.dx += held.lx - e.clientX
            held.dy += held.ly - e.clientY
            held.lx = e.clientX
            held.ly = e.clientY
          } else if (e.pointerType === 'touch' || !driving) return
          const now = Date.now()
          if (now - lastMove.current < MOVE_EVERY_MS) return
          lastMove.current = now
          if (held === null) send([{ t: 'move', ...point(e) }])
          else scrollBy(held)
        },
        onPointerDown: (e) => {
          stage.current.focus({ preventScroll: true })
          e.preventDefault()
          takeOver()
          if (e.pointerType === 'touch') {
            if (touch.current === null) touch.current = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, dx: 0, dy: 0, scrolling: false }
            return
          }
          send([{ t: 'down', button: BUTTONS[e.button] || 'left', ...point(e) }])
        },
        onPointerUp: (e) => {
          e.preventDefault()
          const held = touch.current
          if (e.pointerType !== 'touch') return send([{ t: 'up', button: BUTTONS[e.button] || 'left', ...point(e) }])
          if (held === null || held.id !== e.pointerId) return
          touch.current = null
          if (held.scrolling) return scrollBy(held)
          const at = point(e)
          send([{ t: 'move', ...at }, { t: 'down', button: 'left', ...at }, { t: 'up', button: 'left', ...at }])
        },
        onPointerCancel: (e) => { if (touch.current !== null && touch.current.id === e.pointerId) touch.current = null },
        onContextMenu: e => e.preventDefault(),
        // A stray scroll over the page must not stop an agent mid-step; while it works, only a click takes over.
        onWheel: (e) => {
          if (!driving && agentActive(session)) return
          takeOver()
          send([{ t: 'wheel', dx: e.deltaX, dy: e.deltaY }])
        },
        onKeyDown: (e) => {
          const action = shortcut(e)
          if (action !== null) {
            e.preventDefault()
            if (onShortcut) onShortcut(action)
            return
          }
          // Paste arrives through onPaste, so the clipboard's text is what gets typed.
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return
          e.preventDefault()
          takeOver()
          send([{ t: 'key-down', key: e.key }])
        },
        onKeyUp: (e) => {
          e.preventDefault()
          if (shortcut(e) === null && (driving || taken.current)) send([{ t: 'key-up', key: e.key }])
        },
        onPaste: (e) => {
          e.preventDefault()
          const text = e.clipboardData.getData('text')
          if (!text) return
          takeOver()
          send([{ t: 'text', text }])
        },
      }

      return h(React.Fragment, null,
        h('div', {
          ref: stage, className: 'dbw-stage', 'data-driving': String(driving), 'data-fill': fill ? 'true' : undefined,
          'aria-label': driving ? 'The page: click and type to use it' : 'The page: click it to take over from the agent',
          title: driving ? undefined : 'Click to take over', ...handlers,
        },
          frame ? h('img', { src: frame, alt: 'The page in this browser session', draggable: false }) : null,
          closed ? h('div', { className: 'dbw-note' }, 'This session has closed.') : frame ? null : h('div', { className: 'dbw-note' }, 'Connecting to the browser…'),
          closed ? h(ClosedNotice, { onChanged }) : null),
        // Phones raise their keyboard only for a real text field; whatever lands in it is typed into the page.
        h('input', {
          className: 'dbw-type', 'data-fill': fill ? 'true' : undefined, type: 'text', value: '', placeholder: 'Type into the page…', 'aria-label': 'Type into the page',
          autoCapitalize: 'off', autoCorrect: 'off', autoComplete: 'off', spellCheck: false, enterKeyHint: 'send',
          onFocus: takeOver,
          onChange: (e) => { if (e.target.value) send([{ t: 'text', text: e.target.value }]) },
          onKeyDown: (e) => {
            if (!TYPED_KEYS.includes(e.key) || e.nativeEvent.isComposing) return
            e.preventDefault()
            send([{ t: 'key-down', key: e.key }, { t: 'key-up', key: e.key }])
          },
        }))
    }

    function ClosedNotice({ onChanged }) {
      useEffect(() => { onChanged() }, [onChanged])
      return null
    }

    /** The session's tabs, read while it is on screen; the live view shows the chosen one. */
    function useTabs(id) {
      const read = useCallback(async signal => (await call('tabs', { id }, signal)).tabs, [id])
      const { data, reload } = usePagePoll(read, STATE_EVERY_MS)
      return [data || [], reload]
    }

    // ---- client/viewer.js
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

    // ---- client/page.js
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

    // ---- client/desk.js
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
      const read = useCallback(signal => call('desk', undefined, signal), [])
      const { data: desk, error, setError, replace: setDesk } = usePagePoll(read, STATE_EVERY_MS)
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
      let pending = false
      const tick = async () => {
        const chat = sidebar.mounted.getSnapshot()
        if (chat === undefined || document.visibilityState !== 'visible') return
        if (pending) return
        pending = true
        let desk
        try { desk = await call('desk', undefined, AbortSignal.timeout(10000)) } catch { return } finally { pending = false }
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

    // ---- client/register.js
    // Mounts it all in the app: the CSS, the Browser page in the sidebar, and where dsh's right sidebar is
    // present, the Browser tab of a chat's side panel (the in-app browser) and the watcher that opens it.
    exports.inject = ['slots']
    exports.apply = function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.daemonBrowser = ''
        style.textContent = STYLES.join('')
        document.head.append(style)
        return () => style.remove()
      }, 'daemon-browser: styles')
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: 'daemon-browser', order: 7, label: () => 'Browser',
      }, ({ size }) => h(IconGlobeOutlineRegular, { size })))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'daemon-browser' }, BrowserPage))

      ctx.inject(['sidebarRight', 'sidebarRightTabs'], (panel) => {
        panel.effect(() => panel.sidebarRightTabs.register({
          id: PANEL_ID, kind: PANEL_KIND, priority: 'extension', title: () => 'Browser',
          guide: [{ id: 'open', order: 25, title: () => 'Browser', description: () => 'A real browser you and agents share', icon: IconGlobeOutlineRegular }],
        }), 'daemon-browser: panel tab type')
        panel.slots.inject('sidebar.right.pane.tab', () => panel.slots.register({ name: 'sidebar.right.pane.tab', key: PANEL_ID }, DeskPane))
        panel.effect(() => watchDesk(panel.sidebarRight), 'daemon-browser: open the panel when an agent browses')
      })
    }

    return module.exports
  },
})

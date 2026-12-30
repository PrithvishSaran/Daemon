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

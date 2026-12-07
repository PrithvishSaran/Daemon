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

async function call(path, body) {
  const res = await fetch(API + path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const value = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(value.error || ('HTTP ' + res.status))
  return value
}

/** The service's state (sessions, logins, the machine), read every few seconds while mounted. */
function useBrowserState() {
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const reload = useCallback(async () => {
    try { setState(await call('state')); setError('') } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => {
    void reload()
    const timer = setInterval(reload, STATE_EVERY_MS)
    return () => clearInterval(timer)
  }, [reload])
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

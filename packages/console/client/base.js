// Shared by every page: React and dsh's primitives, the /api/daemon client, time and number words,
// the polling hook, and the page frame (header, panels, stat strip, rows, skeletons) with its CSS.
const React = require('react')
const {
  Button, Switch, Input, Tag, StateDot, SegmentedControl,
  IconQueueOutlineRegular, IconGaugeOutlineRegular, IconAlarmClockOutlineRegular, IconThinkOutlineRegular,
  IconPlayOutlineRegular, IconLayersOutlineRegular, IconRefreshOutlineRegular, IconCopyOutlineRegular, IconFolderOpenOutlineRegular,
} = require('@deepseek-ai/dsh-client-ui-primitives')
const h = React.createElement
const { useCallback, useEffect, useMemo, useState } = React

/** dsh services the pages read; register.js fills them in when the plugin applies (`workspace` is a getter). */
const app = { sessions: null, workspace: null, layout: null }

/** Every file adds its CSS here; register.js mounts it as one <style>. */
const STYLES = []

STYLES.push(`
.dmp { box-sizing: border-box; height: 100%; overflow-y: auto; padding: 28px 32px 56px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px;
  --dmp-s1: #2a78d6; --dmp-s2: #eb6834; --dmp-s3: #1baf7a; --dmp-s4: #eda100; --dmp-s5: #e87ba4; --dmp-s6: #008300; }
body[data-ds-dark-theme] .dmp { --dmp-s1: #3987e5; --dmp-s2: #d95926; --dmp-s3: #199e70; --dmp-s4: #c98500; --dmp-s5: #d55181; --dmp-s6: #0ca30c; }
.dmp-inner { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.dmp-head { display: flex; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 4px; }
.dmp-head-text { flex: 1; min-width: 0; }
.dmp-head h1 { margin: 0; font-size: 22px; line-height: 30px; font-weight: 600; letter-spacing: -0.2px; }
.dmp-sub { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; }
.dmp-fresh { display: flex; align-items: center; gap: 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
.dmp-cols { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.dmp-cols.even { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.dmp-stack { min-width: 0; display: flex; flex-direction: column; gap: 16px; }
.dmp-panel { min-width: 0; padding: 14px 18px 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); }
.dmp-panel > header { display: flex; align-items: center; gap: 8px; min-height: 28px; margin-bottom: 8px; }
.dmp-panel h2 { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
.dmp-count { color: var(--dsw-alias-label-tertiary); font-size: 13px; font-weight: 400; font-variant-numeric: tabular-nums; }
.dmp-grow { flex: 1; }
.dmp-hint { margin: 0 0 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dmp-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); overflow: hidden; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); }
.dmp-stat { min-width: 0; display: flex; flex-direction: column; gap: 2px; padding: 14px 18px 16px; box-shadow: -1px 0 0 var(--dsw-alias-border-l1), 0 -1px 0 var(--dsw-alias-border-l1); }
.dmp-stat-label { display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dmp-stat-value { font-size: 26px; line-height: 34px; font-weight: 600; letter-spacing: -0.4px; font-variant-numeric: tabular-nums; }
.dmp-stat-value small { margin-left: 3px; color: var(--dsw-alias-label-tertiary); font-size: 14px; font-weight: 500; letter-spacing: 0; }
.dmp-stat[data-tone="attention"] .dmp-stat-value { color: var(--dsw-alias-state-warn-label); }
.dmp-stat[data-tone="bad"] .dmp-stat-value { color: var(--dsw-alias-state-error-primary); }
.dmp-stat-note { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
button.dmp-stat { margin: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; transition: background-color 120ms ease-out; }
@media (hover: hover) { button.dmp-stat:hover { background: var(--dsw-alias-interactive-bg-hover); } }
button.dmp-stat:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: -2px; }
.dmp-stat-go { margin-left: auto; color: var(--dsw-alias-label-tertiary); opacity: 0; transition: opacity 120ms ease-out; }
@media (hover: hover) { button.dmp-stat:hover .dmp-stat-go { opacity: 1; } }
button.dmp-stat:focus-visible .dmp-stat-go { opacity: 1; }
.dmp-rows { display: flex; flex-direction: column; margin: 0 -8px; }
.dmp-row { position: relative; box-sizing: border-box; display: flex; align-items: flex-start; gap: 10px; width: 100%; padding: 9px 8px; border-radius: var(--dsw-radius-sm); text-align: left; }
.dmp-row + .dmp-row::before { content: ""; position: absolute; top: 0; left: 8px; right: 8px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
button.dmp-row { margin: 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; transition: background-color 120ms ease-out; }
@media (hover: hover) { button.dmp-row:hover { background: var(--dsw-alias-interactive-bg-hover); } }
button.dmp-row[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover); }
button.dmp-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: -2px; }
.dmp-row-dot { flex: none; display: grid; place-items: center; width: 16px; height: 22px; }
.dmp-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dmp-row-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dmp-row-title > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dmp-row-meta { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dmp-row-side { flex: none; display: flex; align-items: center; gap: 8px; min-height: 22px; color: var(--dsw-alias-label-tertiary); font-size: 12px; font-variant-numeric: tabular-nums; }
.dmp-clamp { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dmp-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.dmp-meta { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dmp-empty { margin: 0; padding: 14px 0 6px; color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; }
.dmp-empty b { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.dmp-chip { display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 22px; white-space: nowrap; }
.dmp-code { padding: 1px 6px; border-radius: 6px; background: var(--dsw-alias-markdown-inline-code); font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; }
.dmp-acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dmp-banner { padding: 12px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
.dmp-msg { margin: 0; font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); }
.dmp-msg.err { color: var(--dsw-alias-state-error-primary); }
.dmp pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--ds-font-family-code); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dmp-feed { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; }
.dmp-feed li { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 12px; padding: 7px 0; overflow-wrap: anywhere; font-size: 13px; line-height: 20px; }
.dmp-feed li + li { box-shadow: 0 -0.5px 0 var(--dsw-alias-border-l2); }
.dmp-feed time { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 20px; font-variant-numeric: tabular-nums; }
.dmp-skel { display: block; border-radius: 8px; background: var(--dsw-alias-bg-skeleton); animation: dmp-pulse 1.4s ease-in-out infinite; }
@keyframes dmp-pulse { 0%, 100% { opacity: .55 } 50% { opacity: 1 } }
@keyframes dmp-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.dmp-inner > * { animation: dmp-in 220ms cubic-bezier(.2, .7, .2, 1) both; }
.dmp-inner > :nth-child(2) { animation-delay: 30ms; }
.dmp-inner > :nth-child(3) { animation-delay: 60ms; }
.dmp-inner > :nth-child(4) { animation-delay: 90ms; }
.dmp-inner > :nth-child(n+5) { animation-delay: 120ms; }
.dmp-rise { animation: dmp-in 200ms cubic-bezier(.2, .7, .2, 1) both; }
@media (prefers-reduced-motion: reduce) { .dmp-inner > *, .dmp-rise, .dmp-skel { animation: none; } button.dmp-row, button.dmp-stat, .dmp-stat-go { transition: none; } }
@media (max-width: 1000px) { .dmp-cols, .dmp-cols.even { grid-template-columns: 1fr; } }
@media (max-width: 767px) { .dmp { padding: 20px 16px 40px; } .dmp-stat-value { font-size: 22px; line-height: 30px; } }
`)

async function api(path, init) {
  const res = await fetch('/api/daemon/' + path, {
    credentials: 'same-origin',
    // A host that is still starting can hold a request open; the callers retry.
    signal: AbortSignal.timeout(10000),
    ...init,
    headers: init && init.body ? { 'content-type': 'application/json' } : undefined,
  })
  let body
  try { body = await res.json() } catch { body = {} }
  if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status))
  return body
}

function ago(at) {
  if (!at) return ''
  const s = Math.max(0, (Date.now() - new Date(at).getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return Math.floor(s / 60) + ' min ago'
  if (s < 86400) return Math.floor(s / 3600) + ' h ago'
  return Math.floor(s / 86400) + ' d ago'
}
function clock(at) {
  const d = new Date(at)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}
/** "14:05" today, "Nov 12 14:05" before. */
function when(at) {
  const d = new Date(at)
  const today = new Date().toDateString() === d.toDateString()
  return (today ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ') + clock(at)
}
/** The local calendar day as "YYYY-MM-DD", the form daemon's spend rows use. */
function dayKey(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}
function plural(n, word, many) {
  return n + ' ' + (n === 1 ? word : (many || word + 's'))
}
const COMPACT = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
function tokens(n) {
  return COMPACT.format(n)
}
/** A share of the weekly quota: more decimals for the small numbers a day usually is. */
function pct(n) {
  return (n === 0 ? '0' : n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(1) : n.toFixed(2)) + '%'
}

/** One `/api/daemon/<path>` read, repeated every `ms` while the page is open; `reload` after an action. */
function usePoll(path, ms) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const reload = useCallback(async () => {
    try { setData(await api(path)); setError('') } catch (err) { setError(err.message) }
  }, [path])
  useEffect(() => {
    void reload()
    const timer = setInterval(reload, ms)
    return () => clearInterval(timer)
  }, [reload, ms])
  return { data, error, reload }
}

/** Re-renders every `ms`, so "2 min ago" words stay true. */
function useTick(ms) {
  const [, setTick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTick(t => t + 1), ms)
    return () => clearInterval(timer)
  }, [ms])
}

function Page({ title, sub, at, onRefresh, children }) {
  useTick(15000)
  return h('div', { className: 'dmp' }, h('div', { className: 'dmp-inner' },
    h('div', { className: 'dmp-head' },
      h('div', { className: 'dmp-head-text' }, h('h1', null, title), sub ? h('p', { className: 'dmp-sub' }, sub) : null),
      onRefresh ? h('div', { className: 'dmp-fresh' },
        at ? h('span', { title: new Date(at).toLocaleString() }, 'Updated ' + ago(at)) : null,
        h(Button, { variant: 'outline', size: 'sm', onClick: onRefresh, icon: h(IconRefreshOutlineRegular, { size: 16 }) }, 'Refresh')) : null),
    children))
}

function Panel({ title, count, side, hint, className, children }) {
  return h('section', { className: 'dmp-panel' + (className ? ' ' + className : '') },
    h('header', null, h('h2', null, title), count === undefined ? null : h('span', { className: 'dmp-count' }, String(count)), h('span', { className: 'dmp-grow' }), side || null),
    hint ? h('p', { className: 'dmp-hint' }, hint) : null,
    children)
}

/** Shows one of daemon's sidebar pages (its `main` key), as if picked in the sidebar. */
function openPage(id) {
  const layout = app.layout && app.layout()
  if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(id)
}

/**
 * The row of headline numbers at the top of a page: `{ label, value, unit?, note?, tone?, dot?, page? }`.
 * A stat with `page` opens that page, so the number the owner reacts to is one press from its list.
 */
function Stats({ items }) {
  return h('div', { className: 'dmp-stats', role: 'list' }, items.map(s => {
    const body = [
      h('span', { className: 'dmp-stat-label', key: 'l' }, s.dot ? h(StateDot, { state: s.dot, size: s.dot === 'ongoing' ? 12 : 8 }) : null, s.label,
        s.page ? h('span', { className: 'dmp-stat-go', 'aria-hidden': true }, '→') : null),
      h('span', { className: 'dmp-stat-value', key: 'v' }, s.value, s.unit ? h('small', null, s.unit) : null),
      s.note ? h('span', { className: 'dmp-stat-note', key: 'n' }, s.note) : null,
    ]
    return h('div', { role: 'listitem', key: s.label, style: { display: 'grid' } }, s.page
      ? h('button', { type: 'button', className: 'dmp-stat', 'data-tone': s.tone || undefined, onClick: () => openPage(s.page), title: 'Open ' + s.pageLabel }, body)
      : h('div', { className: 'dmp-stat', 'data-tone': s.tone || undefined }, body))
  }))
}

function Empty({ children }) {
  return h('p', { className: 'dmp-empty' }, children)
}

/** The page's shape while its first answer is on the way, instead of a bare "Loading". */
function Skeleton({ title, error }) {
  return h(Page, { title },
    error ? h('p', { className: 'dmp-msg err', role: 'alert' }, error) : null,
    h('span', { className: 'dmp-skel', style: { height: 84 } }),
    h('div', { className: 'dmp-cols' }, h('span', { className: 'dmp-skel', style: { height: 220 } }), h('span', { className: 'dmp-skel', style: { height: 220 } })),
    h('span', { className: 'dmp-skel', style: { height: 160 } }))
}

function Note({ note }) {
  return note && note.text ? h('p', { className: 'dmp-msg' + (note.tone === 'err' ? ' err' : ''), role: note.tone === 'err' ? 'alert' : 'status' }, note.text) : null
}

const STAGE_TONE = { queued: 'neutral', running: 'info', 'waiting-person': 'warning', checking: 'info', parked: 'warning', ready: 'success', failed: 'danger', stopped: 'quiet' }
const STAGE_DOT = { queued: 'idle', running: 'ongoing', checking: 'ongoing', 'waiting-person': 'warning', parked: 'warning', ready: 'done', failed: 'error', stopped: 'idle' }
const THREAD = id => id.startsWith('web:') ? 'web chat' : id.startsWith('local:') ? 'local' : id.split(':')[0]

STYLES.push(`
.dmp-day { padding: 12px 0 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; font-weight: 600; }
.dmp-feed .dmp-day:first-child { padding-top: 0; }
.dmp-feed li.dmp-day, .dmp-feed li.dmp-day + li { box-shadow: none; }
.dmp-feed li.dmp-day { display: block; }
.dmp-feed li[data-quiet="true"] > span { color: var(--dsw-alias-label-tertiary); }
.dmp-more { display: flex; justify-content: center; padding-top: 6px; box-shadow: 0 -0.5px 0 var(--dsw-alias-border-l2); }
.dmp-times { margin-left: 6px; color: var(--dsw-alias-label-tertiary); font-size: 12px; font-variant-numeric: tabular-nums; }
.dmp-filters { display: flex; gap: 4px; flex-wrap: wrap; }
.dmp-filter { height: 24px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 22px; cursor: pointer; }
.dmp-filter[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); border-color: transparent; }
.dmp-filter:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: 1px; }
.dmp-clear { display: flex; align-items: center; gap: 14px; padding: 18px 20px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); }
.dmp-clear-mark { flex: none; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 50%; background: var(--dsw-alias-interactive-bg-hover); }
.dmp-clear h2 { margin: 0; font-size: 15px; line-height: 22px; font-weight: 600; }
.dmp-clear p { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; }
`)

/** A machine's online/offline lines: noisy alone, so a run of them for one machine folds into one line. */
const PRESENCE = /^(.*) (came online|went offline)$/

/**
 * The feed as shown: newest first, a run of one machine's presence changes folded into one line that
 * counts them, and each item tagged with what it is about for the filters.
 */
function foldFeed(events) {
  const out = []
  for (const e of events) {
    const presence = e.kind === 'site.online' || e.kind === 'site.offline' ? PRESENCE.exec(e.text) : null
    const last = out[out.length - 1]
    if (presence && last && last.machine === presence[1]) {
      last.count += 1
      last.from = e.at
      continue
    }
    // Newest first, so a stop right before a start is one restart.
    if (e.kind === 'kernel.stop' && last && last.kind === 'kernel.boot' && last.restart === undefined) {
      last.restart = true
      last.text = 'daemon restarted'
      const before = out[out.length - 2]
      if (before && before.restart && before.machine === null) { before.count += last.count; before.from = last.from; out.pop() }
      continue
    }
    const text = words(e)
    if (!presence && last && last.machine === null && last.kind === e.kind && last.text === text) {
      last.count += 1
      last.from = e.at
      continue
    }
    out.push({ ...e, text, machine: presence ? presence[1] : null, count: 1, from: e.at })
  }
  return out
}

/** A kind the kernel has no words for arrives as the kind itself, or as "kind · subject". */
function words(e) {
  const raw = /^([a-z]+\.[a-z.-]+)(?: · (.*))?$/.exec(e.text)
  if (!raw || raw[1] !== e.kind) return e.text
  const said = e.kind.replace(/[._-]/g, ' ').replace(/^./, c => c.toUpperCase())
  return raw[2] ? said + ' (' + raw[2] + ')' : said
}

/** What a ledger kind is about: work (Tickets, legs, checks), machines, or daemon itself. */
function topicOf(kind) {
  if (/^(ticket|leg|check|baton|routine)\./.test(kind)) return 'work'
  if (/^site\./.test(kind)) return 'machines'
  return 'daemon'
}

function dayLabel(at) {
  const d = new Date(at)
  const today = new Date()
  const yesterday = new Date(today.getTime() - 86400000)
  if (d.toDateString() === today.toDateString()) return 'Today'
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

/** The feed with a heading per day; `limit` caps the items shown after folding, `onMore` offers the rest. */
function Feed({ events, limit, onMore, moreLabel }) {
  const all = foldFeed(events)
  const items = all.slice(0, limit)
  const rows = []
  let day = ''
  for (const [i, e] of items.entries()) {
    const label = dayLabel(e.at)
    if (label !== day) { day = label; rows.push(h('li', { key: 'd' + i, className: 'dmp-day' }, label)) }
    const since = dayLabel(e.from) === label ? clock(e.from) : when(e.from)
    rows.push(h('li', { key: i, 'data-quiet': e.machine !== null ? 'true' : undefined },
      h('time', { dateTime: e.at, title: new Date(e.at).toLocaleString() }, clock(e.at)),
      h('span', { title: e.kind }, e.text, e.count > 1 ? h('span', { className: 'dmp-times' }, e.machine !== null ? e.count + ' on/off changes since ' + since : '×' + e.count + ' since ' + since) : null)))
  }
  const rest = all.length - items.length
  return h('div', null,
    h('ol', { className: 'dmp-feed' }, rows),
    onMore && rest > 0 ? h('div', { className: 'dmp-more' }, h(Button, { variant: 'ghost', size: 'sm', onClick: onMore }, moreLabel || 'Show ' + Math.min(rest, limit) + ' more')) : null)
}

/** Pill toggles for a small fixed set of choices. */
function Filters({ options, value, onChange, label }) {
  return h('div', { className: 'dmp-filters', role: 'group', 'aria-label': label },
    options.map(o => h('button', { key: o.value, type: 'button', className: 'dmp-filter', 'aria-pressed': value === o.value, onClick: () => onChange(o.value) }, o.label)))
}

/** The calm state of a page with nothing waiting: one line of what is true, one of what to expect. */
function AllClear({ title, mark, children }) {
  return h('div', { className: 'dmp-clear dmp-rise', role: 'status' },
    h('span', { className: 'dmp-clear-mark' }, h(StateDot, { state: mark || 'done', size: 10 })),
    h('div', null, h('h2', null, title), h('p', null, children)))
}

/** Questions and approvals waiting on the owner, without counting a card twice. */
function waiting(board) {
  const { cards, needs } = board.inbox
  const cardText = new Set(cards.map(c => c.text.slice(0, 120)))
  const others = needs.filter(n => !((n.kind === 'question' || n.kind === 'approval') && cardText.has(n.title)))
  return { cards, others, total: cards.length + others.length }
}

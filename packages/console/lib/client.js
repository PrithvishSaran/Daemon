// GENERATED from client/*.js by scripts/build-client.ts: edit those files, then run
//   node packages/console/scripts/build-client.ts
// Browser half of @daemon/console in dsh's client bundle format (window.__ModuleLoader__.load + an
// injected require), so dsh loads it with no build of its own: Settings > Daemon, and the sidebar
// pages Overview, Inbox, Runs, Activity, Learning, Automations and Computer, and the + menu's My computer. Data comes from /api/daemon/* on
// this same origin, behind dsh's own browser session, and the app's chats from dsh's session list.
window.__ModuleLoader__.load({
  id: '@daemon/console',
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
      const read = useCallback(signal => api(path, { signal }), [path])
      return usePagePoll(read, ms)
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

    // ---- client/settings.js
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
      const [open, setOpen] = useState(null)
      const [note, setNote] = useState('')
      const { data: view, error, reload: load } = usePoll('platforms', open ? 0 : 5000)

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
      const { data: view, error } = usePoll('machines', 10000)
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

    // ---- client/charts.js
    // Charts drawn with plain elements: a stacked column chart over days (legend, hover tooltip, a table
    // view) and a list of labelled bars. Marks take the series colours (--dmp-s1..6, validated for both
    // themes); every word and number stays in dsh's text colours.
    STYLES.push(`
    .dmp-cc-top { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; margin-bottom: 10px; }
    .dmp-cc-key { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
    .dmp-cc-key b { color: var(--dsw-alias-label-tertiary); font-weight: 400; }
    .dmp-sw { flex: none; width: 8px; height: 8px; border-radius: 2px; }
    .dmp-cc { position: relative; display: grid; grid-template-columns: 44px minmax(0, 1fr); }
    .dmp-cc-axis { position: relative; }
    .dmp-cc-axis span { position: absolute; right: 8px; transform: translateY(50%); color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 14px; font-variant-numeric: tabular-nums; }
    .dmp-cc-plot { position: relative; }
    .dmp-cc-grid { position: absolute; left: 0; right: 0; height: 1px; background: var(--dsw-alias-border-l1); }
    .dmp-cc-cols { position: absolute; inset: 0; display: flex; align-items: stretch; }
    .dmp-cc-col { flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; margin: 0; padding: 0; border: 0; background: transparent; cursor: default; }
    .dmp-cc-col:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: -2px; border-radius: 4px; }
    .dmp-cc-col[data-on="true"] { background: var(--dsw-alias-interactive-bg-hover); border-radius: 4px; }
    .dmp-cc-stack { display: flex; flex-direction: column-reverse; gap: 2px; width: min(24px, 64%); overflow: hidden; border-radius: 4px 4px 0 0; }
    .dmp-cc-stack > i { display: block; min-height: 1px; }
    .dmp-cc-x { display: flex; grid-column: 2; margin-top: 6px; }
    .dmp-cc-x span { flex: 1; min-width: 0; overflow: hidden; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 14px; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .dmp-cc-tip { position: absolute; z-index: 2; bottom: calc(100% + 6px); min-width: 150px; padding: 8px 10px; transform: translateX(-50%); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-tooltip-bg); color: var(--dsw-alias-toast-label); box-shadow: 0 6px 20px rgb(0 0 0 / 18%); font-size: 12px; line-height: 18px; pointer-events: none; font-variant-numeric: tabular-nums; }
    .dmp-cc-tip strong { display: block; margin-bottom: 2px; font-weight: 600; }
    .dmp-cc-tip div { display: flex; align-items: center; gap: 6px; }
    .dmp-cc-tip div span:nth-child(2) { flex: 1; }
    .dmp-table { width: 100%; border-collapse: collapse; font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
    .dmp-table th { padding: 6px 8px; color: var(--dsw-alias-label-tertiary); font-weight: 500; text-align: right; white-space: nowrap; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
    .dmp-table td { padding: 6px 8px; text-align: right; border-bottom: 0.5px solid var(--dsw-alias-border-l1); }
    .dmp-table :is(th, td):first-child { text-align: left; }
    .dmp-table tbody tr.dmp-click { cursor: pointer; }
    @media (hover: hover) { .dmp-table tbody tr.dmp-click:hover { background: var(--dsw-alias-interactive-bg-hover); } }
    .dmp-table-wrap { overflow-x: auto; margin: 0 -8px; }
    .dmp-bl { display: flex; flex-direction: column; gap: 10px; }
    .dmp-bl-row { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .dmp-bl-btn { margin: -4px -8px; padding: 4px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; transition: background-color 120ms ease-out; }
    @media (hover: hover) { .dmp-bl-btn:hover { background: var(--dsw-alias-interactive-bg-hover); } }
    .dmp-bl-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color); outline-offset: -2px; }
    .dmp-bl-text { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 13px; line-height: 18px; }
    .dmp-bl-text > span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dmp-bl-text > span:last-child { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
    .dmp-bl-track { height: 6px; }
    .dmp-bl-track > i { display: block; height: 100%; min-width: 2px; border-radius: 0 3px 3px 0; background: var(--dsw-alias-brand-primary-new-colorprimary-new-color); transform-origin: left; animation: dmp-grow 320ms cubic-bezier(.2, .7, .2, 1) both; }
    @keyframes dmp-grow { from { transform: scaleX(0.6); opacity: 0; } to { transform: none; opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .dmp-bl-track > i { animation: none; } }
    `)

    /** The smallest round number (1, 1.2, 1.5, 2, ... 8 times a power of ten) that is at least `n`. */
    function niceMax(n) {
      if (!(n > 0)) return 1
      const step = 10 ** Math.floor(Math.log10(n))
      for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * step >= n) return m * step
      return 10 * step
    }

    /**
     * Stacked columns, one per day, oldest first. `days`: `{ key, label, total, parts: { [series]: n }, note? }`;
     * `series`: `[{ key, label }]` in their fixed colour order (colour follows the series, never its rank).
     */
    function ColumnChart({ days, series, format, height }) {
      const [on, setOn] = useState(null)
      const [table, setTable] = useState(false)
      const shown = series.map((s, i) => ({ ...s, color: 'var(--dmp-s' + (i + 1) + ')', total: days.reduce((n, d) => n + (d.parts[s.key] || 0), 0) }))
        .filter(s => s.total > 0)
      const max = niceMax(Math.max(0, ...days.map(d => d.total)))
      const plotHeight = height || 160
      const tip = on === null ? null : days[on]
      const toggle = h(Button, { variant: 'ghost', size: 'sm', onClick: () => setTable(!table), 'aria-pressed': table }, table ? 'Chart' : 'Table')
      if (table) {
        return h('div', null,
          h('div', { className: 'dmp-cc-top' }, h('span', { className: 'dmp-grow' }), toggle),
          h('div', { className: 'dmp-table-wrap' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null, h('th', null, 'Day'), shown.map(s => h('th', { key: s.key }, s.label)), h('th', null, 'Total'))),
            h('tbody', null, [...days].reverse().map(d => h('tr', { key: d.key },
              h('td', null, d.label), shown.map(s => h('td', { key: s.key }, format(d.parts[s.key] || 0))), h('td', null, format(d.total))))))))
      }
      return h('div', null,
        h('div', { className: 'dmp-cc-top' },
          shown.length > 1 ? shown.map(s => h('span', { className: 'dmp-cc-key', key: s.key }, h('span', { className: 'dmp-sw', style: { background: s.color } }), s.label, h('b', null, format(s.total)))) : null,
          h('span', { className: 'dmp-grow' }), toggle),
        h('div', { className: 'dmp-cc', onMouseLeave: () => setOn(null) },
          h('div', { className: 'dmp-cc-axis', style: { height: plotHeight } }, [0, 0.5, 1].map(f => h('span', { key: f, style: { bottom: f * 100 + '%' } }, format(max * f)))),
          h('div', { className: 'dmp-cc-plot', style: { height: plotHeight } },
            [0, 0.5, 1].map(f => h('i', { className: 'dmp-cc-grid', key: f, style: { bottom: f * 100 + '%' } })),
            h('div', { className: 'dmp-cc-cols' }, days.map((d, i) => h('button', {
              key: d.key, type: 'button', className: 'dmp-cc-col', 'data-on': on === i,
              'aria-label': d.label + ': ' + format(d.total) + shown.filter(s => d.parts[s.key] > 0).map(s => ', ' + s.label + ' ' + format(d.parts[s.key])).join(''),
              onMouseEnter: () => setOn(i), onFocus: () => setOn(i), onBlur: () => setOn(null),
            }, d.total > 0 ? h('div', { className: 'dmp-cc-stack', style: { height: (d.total / max) * 100 + '%' } },
              shown.filter(s => d.parts[s.key] > 0).map(s => h('i', { key: s.key, style: { flexGrow: d.parts[s.key], background: s.color } }))) : null))),
            tip ? h('div', { className: 'dmp-cc-tip', style: { left: Math.min(88, Math.max(12, ((on + 0.5) / days.length) * 100)) + '%' } },
              h('strong', null, tip.label + ' · ' + format(tip.total)),
              shown.filter(s => tip.parts[s.key] > 0).map(s => h('div', { key: s.key }, h('span', { className: 'dmp-sw', style: { background: s.color } }), h('span', null, s.label), h('span', null, format(tip.parts[s.key])))),
              tip.note ? h('div', null, tip.note) : null) : null),
          h('div', { className: 'dmp-cc-x' }, days.map((d, i) => h('span', { key: d.key }, i % 2 === (days.length - 1) % 2 ? d.short : '')))))
    }

    /** Labelled bars, largest first: `rows` of `{ key, label, value, title?, onClick? }`. */
    function BarList({ rows, format }) {
      const max = Math.max(1, ...rows.map(r => r.value))
      return h('div', { className: 'dmp-bl' }, rows.map(r => h(r.onClick ? 'button' : 'div', {
        key: r.key, className: 'dmp-bl-row' + (r.onClick ? ' dmp-bl-btn' : ''), title: r.title, type: r.onClick ? 'button' : undefined, onClick: r.onClick,
      },
      h('div', { className: 'dmp-bl-text' }, h('span', null, r.label), h('span', null, format(r.value))),
      h('div', { className: 'dmp-bl-track' }, h('i', { style: { width: (r.value / max) * 100 + '%' } })))))
    }

    /** The last `n` local days ending today, oldest first, with spend rows folded in by role. */
    function lastDays(usage, n) {
      const byDay = new Map(usage.map(u => [u.day, u]))
      const out = []
      for (let i = n - 1; i >= 0; i--) {
        const d = new Date()
        d.setDate(d.getDate() - i)
        const key = dayKey(d)
        const u = byDay.get(key)
        out.push({
          key,
          label: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }),
          short: i === 0 ? 'Today' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
          total: u ? u.pct : 0,
          parts: u ? u.byRole : {},
          note: u ? plural(u.requests, 'request') : 'no model use',
        })
      }
      return out
    }

    /** daemon's model roles in a fixed order, so each keeps its colour on every page. */
    const ROLES = [
      { key: 'worker', label: 'Workers' },
      { key: 'checker', label: 'Checker' },
      { key: 'desk', label: 'Desk' },
      { key: 'memory', label: 'Memory' },
      { key: 'learner', label: 'Learning' },
      { key: 'router', label: 'Router' },
    ]

    // ---- client/chats.js
    // The app's own chats, read live from dsh's session list (no request to daemon): which are working,
    // the /goal each holds, the tokens each has used and the questions it waits on. Opening one, or
    // starting a new one with a prompt in its composer, goes through dsh's workspace navigation.
    const PRESET_NAMES = {
      daemon: 'daemon', 'daemon-chat': 'Chat', 'daemon-code': 'Code', 'daemon-review': 'Review', 'daemon-research': 'Research',
      'daemon-ops': 'Ops', 'daemon-batch': 'Batch', 'daemon-terminal': 'Terminal', 'daemon-builder': 'Builder',
      // daemon's own sessions: the Desk answering chat platforms, and its memory and router lanes.
      'daemon-desk': 'Desk', 'daemon-reflect': 'Desk', 'daemon-memory': 'Memory', 'daemon-memory-ask': 'Memory', 'daemon-router': 'Router',
    }
    const GOAL_TONE = { active: 'info', paused: 'neutral', blocked: 'warning', complete: 'success' }
    const NO_SESSIONS = { ids: [], byId: {}, projectionsBySession: {} }

    function useSessionList() {
      const store = app.sessions && app.sessions.list
      const subscribe = useCallback(fn => (store ? store.subscribe(fn) : () => {}), [store])
      const snapshot = useCallback(() => (store ? store.getSnapshot() : NO_SESSIONS), [store])
      return React.useSyncExternalStore(subscribe, snapshot)
    }

    /** One entry per top-level chat the host lists (helpers counted on their parent), latest activity first. */
    function chatRows(state) {
      const helpers = new Map()
      for (const id of state.ids) {
        const s = state.byId[id]
        if (s && s.parentId && s.running) helpers.set(s.parentId, (helpers.get(s.parentId) || 0) + 1)
      }
      const rows = []
      for (const id of state.ids) {
        const s = state.byId[id]
        if (!s || s.blank || s.parentId || s.origin === 'subagent') continue
        const read = state.projectionsBySession[id]
        const v = { ...(read && read.values), ...s.projectionValues }
        const usage = v.tokenUsage
        const model = v.modelSelection && (v.modelSelection.lastUsed || v.modelSelection.next)
        const goal = v.goal && v.goal.goal
        rows.push({
          id,
          title: s.displayTitle || s.title || id,
          running: s.running === true,
          updatedAt: s.updatedAt,
          preset: v.agentPreset ? PRESET_NAMES[v.agentPreset] || v.agentPreset : null,
          model: model ? model.model : null,
          helpers: helpers.get(id) || 0,
          asks: v.userQuestions && v.userQuestions.active ? v.userQuestions.active.length : 0,
          usage: usage ? {
            fresh: usage.uncachedInputTokens + usage.cacheWriteTokens,
            cached: usage.cacheReadTokens,
            output: usage.outputTokens,
            total: usage.uncachedInputTokens + usage.cacheWriteTokens + usage.cacheReadTokens + usage.outputTokens,
          } : null,
          goal: goal ? {
            objective: goal.objective,
            phase: goal.phase,
            blocked: goal.blockedReason ? goal.blockedReason.message : null,
            rounds: v.goal.roundsStarted,
            max: goal.maxGoalRounds,
            updatedAt: v.goal.updatedAt,
          } : null,
        })
      }
      return rows.sort((a, b) => b.updatedAt - a.updatedAt)
    }

    function useChats() {
      const state = useSessionList()
      return useMemo(() => chatRows(state), [state])
    }

    function openChat(id) {
      const workspace = app.workspace && app.workspace()
      if (workspace && typeof workspace.openSession === 'function') workspace.openSession(id)
    }

    /** A new chat on `preset` with `prompt` waiting in its composer (not sent). */
    function startChat(preset, prompt) {
      const workspace = app.workspace && app.workspace()
      if (workspace && typeof workspace.startSession === 'function') workspace.startSession(undefined, { agentPreset: preset, prompt, whenDraftExists: 'replace' })
    }

    function chatMeta(c) {
      return [c.preset, c.model, c.usage ? tokens(c.usage.total) + ' tokens' : null, c.helpers ? plural(c.helpers, 'helper') + ' working' : null, ago(c.updatedAt)]
        .filter(Boolean).join(' · ')
    }

    /** A chat as a row: working spinner or idle dot, title, mode, model, tokens; pressing it opens the chat. */
    function ChatRow({ chat }) {
      return h('button', { type: 'button', className: 'dmp-row dmp-rise', onClick: () => openChat(chat.id), title: 'Open this chat' },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: chat.asks ? 'warning' : chat.running ? 'ongoing' : 'idle', size: chat.running && !chat.asks ? 12 : 8 })),
        h('span', { className: 'dmp-row-main' },
          h('span', { className: 'dmp-row-title' }, h('span', null, chat.title), chat.asks ? h(Tag, { tone: 'warning' }, 'asks you') : null),
          h('span', { className: 'dmp-row-meta' }, chatMeta(chat))),
        h('span', { className: 'dmp-row-side' }, chat.running ? 'working' : ''))
    }

    /**
     * A /goal as a row: what done looks like, its phase, and why it is blocked, clipped (the chat has the
     * whole story). Rounds are a spend count against a cap, not progress toward done, so they stay words.
     */
    function GoalRow({ chat }) {
      const g = chat.goal
      return h('button', { type: 'button', className: 'dmp-row dmp-rise', onClick: () => openChat(chat.id), title: 'Open the chat that holds this goal' },
        h('span', { className: 'dmp-row-main', style: { gap: 4 } },
          h('span', { className: 'dmp-row-title' }, h(Tag, { tone: GOAL_TONE[g.phase] || 'neutral' }, g.phase), h('span', { className: 'dmp-meta' }, chat.title)),
          h('span', { className: 'dmp-clamp', style: { fontWeight: 500 } }, g.objective),
          g.blocked ? h('span', { className: 'dmp-row-meta dmp-clamp', title: g.blocked }, 'Blocked: ' + g.blocked) : null,
          h('span', { className: 'dmp-meta' }, plural(g.rounds, 'round') + ' used of ' + g.max + (g.updatedAt ? ' · ' + ago(g.updatedAt) : ''))))
    }

    // ---- client/overview.js
    // Overview: the page the owner opens to see everything at once. What is working right now (the app's
    // chats and daemon's background work), the goals chats are pursuing, what waits on the owner, and how
    // much model use all of it costs.
    const RECENT_CHATS = 5
    const TOKEN_ROWS = 6
    const FEED_ROWS = 8
    const NEED_ROWS = 4

    /** Background work as a row: what it is, where it runs, and the worker's latest words. */
    function WorkRow({ run }) {
      const last = run.progress.length ? run.progress[run.progress.length - 1].text : run.lastReport ? run.lastReport.summary : null
      const dot = STAGE_DOT[run.stage] || 'idle'
      return h('div', { className: 'dmp-row dmp-rise' },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: dot, size: dot === 'ongoing' ? 12 : 8 })),
        h('span', { className: 'dmp-row-main' },
          h('span', { className: 'dmp-row-title' }, h('span', null, run.title), h(Tag, { tone: STAGE_TONE[run.stage] || 'neutral' }, run.stage)),
          h('span', { className: 'dmp-row-meta' }, ['background work', run.site === 'this server' ? null : 'on ' + run.site, run.leg ? 'leg ' + run.leg.number : null, 'asked ' + ago(run.createdAt)].filter(Boolean).join(' · ')),
          last ? h('span', { className: 'dmp-row-meta dmp-clamp' }, last) : null))
    }

    function lastReport(recent) {
      const report = recent.map(r => r.lastReport).find(Boolean)
      return report ? 'last result ' + ago(report.at) : 'nothing finished yet'
    }

    /** What waits on the owner, compact: cards, chats asking, then other needs; the Inbox has the buttons. */
    function NeedsPanel({ cards, asking, others, total }) {
      const rows = [
        ...cards.map(c => ({ key: 'c' + c.itemId, dot: 'warning', tag: c.purpose === 'question' ? 'question' : 'decision', tone: c.purpose === 'question' ? 'info' : 'warning', title: c.text, meta: THREAD(c.threadId) + ' · ' + ago(c.at) })),
        ...asking.map(c => ({ key: 'a' + c.id, dot: 'warning', tag: 'asks you', tone: 'warning', title: c.title, meta: 'chat · ' + ago(c.updatedAt), chat: c.id })),
        ...others.map(n => ({ key: 'n' + n.kind + n.ref, dot: n.kind === 'incident' || n.kind === 'failed' ? 'error' : 'warning', tag: NEED_LABEL[n.kind] || n.kind, tone: NEED_TONE[n.kind] || 'neutral', title: n.title, meta: n.detail.replace(/^(parked|failed): /, '') + ' · ' + ago(n.since) })),
      ]
      const shown = rows.slice(0, NEED_ROWS)
      return h(Panel, { title: 'Needs you', count: total, side: h(Button, { variant: 'outline', size: 'sm', onClick: () => openPage('daemon-inbox') }, 'Open Inbox') },
        h('div', { className: 'dmp-rows' }, shown.map(r => h('button', { key: r.key, type: 'button', className: 'dmp-row dmp-rise', onClick: () => r.chat ? openChat(r.chat) : openPage('daemon-inbox'), title: r.chat ? 'Open this chat' : 'Open the Inbox' },
          h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: r.dot, size: 8 })),
          h('span', { className: 'dmp-row-main' },
            h('span', { className: 'dmp-row-title' }, h('span', null, r.title), h(Tag, { tone: r.tone }, r.tag)),
            h('span', { className: 'dmp-row-meta dmp-clamp' }, r.meta))))),
        rows.length > shown.length ? h('p', { className: 'dmp-hint', style: { margin: '8px 0 0' } }, plural(rows.length - shown.length, 'more thing') + ' in the Inbox.') : null)
    }

    /** Two columns when both have something, one otherwise. */
    function Cols({ left, right }) {
      const l = left.filter(Boolean)
      const r = right.filter(Boolean)
      if (!l.length || !r.length) return [...l, ...r]
      return h('div', { className: 'dmp-cols' }, h('div', { className: 'dmp-stack' }, l), h('div', { className: 'dmp-stack' }, r))
    }

    function OverviewPage() {
      const board = usePoll('board', 5000)
      const runs = usePoll('runs', 6000)
      const chats = useChats()
      if (!board.data || !runs.data) return h(Skeleton, { title: 'Overview', error: board.error || runs.error })
      const { header, usage } = board.data.activity
      const days = lastDays(usage, 14)
      const week = days.slice(-7).reduce((n, d) => n + d.total, 0)
      const used = days.some(d => d.total > 0)
      const working = chats.filter(c => c.running)
      const asking = chats.filter(c => c.asks > 0)
      // Blocked goals first: they are the ones that need the owner.
      const goals = chats.filter(c => c.goal && c.goal.phase !== 'complete').sort((a, b) => (b.goal.phase === 'blocked') - (a.goal.phase === 'blocked'))
      const blocked = goals.filter(c => c.goal.phase === 'blocked').length
      const done = chats.filter(c => c.goal && c.goal.phase === 'complete').slice(0, 3)
      const live = runs.data.live
      const inbox = waiting(board.data)
      const owed = inbox.total + asking.length
      const now = [...asking.filter(c => !c.running), ...working]
      const tokenRows = chats.filter(c => c.usage && c.usage.total > 0).sort((a, b) => b.usage.total - a.usage.total)
      const totalTokens = tokenRows.reduce((n, c) => n + c.usage.total, 0)

      const sub = [
        working.length ? plural(working.length, 'chat') + ' working' : 'No chat is working',
        live.length ? plural(live.length, 'piece') + ' of background work' : null,
        owed ? plural(owed, 'thing') + ' waiting on you' : 'nothing waits on you',
      ].filter(Boolean).join(' · ')

      const activity = now.length || live.length
        ? h(Panel, { key: 'now', title: 'Now', count: now.length + live.length },
          h('div', { className: 'dmp-rows' }, now.map(c => h(ChatRow, { key: c.id, chat: c })), live.map(r => h(WorkRow, { key: r.ticketId, run: r }))))
        : chats.length
          ? h(Panel, { key: 'recent', title: 'Recent chats' }, h('div', { className: 'dmp-rows' }, chats.slice(0, RECENT_CHATS).map(c => h(ChatRow, { key: c.id, chat: c }))))
          : h(AllClear, { key: 'start', title: 'No chats yet', mark: 'idle' }, 'Start one with New Session. In a chat, ', h('b', null, '/goal'), ' followed by what "done" looks like keeps it working, round after round, until it gets there.')

      return h(Page, { title: 'Overview', sub, at: board.data.at, onRefresh: () => { void board.reload(); void runs.reload() } },
        h(Stats, { items: [
          { label: 'Waiting on you', value: String(owed), tone: owed ? 'attention' : undefined, dot: owed ? 'warning' : 'done', note: owed ? [inbox.total ? inbox.total + ' in the Inbox' : null, asking.length ? plural(asking.length, 'chat') + ' asking' : null].filter(Boolean).join(', ') : 'all clear', page: 'daemon-inbox', pageLabel: 'the Inbox' },
          { label: 'Chats working', value: String(working.length), dot: working.length ? 'ongoing' : 'idle', note: plural(chats.length, 'chat') + ' in the app' },
          { label: 'Background work', value: String(live.length), dot: live.some(r => r.stage === 'running' || r.stage === 'checking') ? 'ongoing' : undefined, note: lastReport(runs.data.recent), page: 'daemon-runs', pageLabel: 'Runs' },
          { label: 'Goals', value: String(goals.length), tone: blocked ? 'attention' : undefined, note: blocked ? blocked + ' blocked' : goals.length ? 'pursued with /goal' : 'none set' },
          { label: 'Quota today', value: pct(header.spend.pct), note: pct(week) + ' over 7 days' + (header.spend.capPct === null ? '' : ' · cap ' + header.spend.capPct + '%'), page: 'daemon-activity', pageLabel: 'Activity' },
        ] }),
        Cols({
          left: [owed ? h(NeedsPanel, { key: 'needs', cards: inbox.cards, asking, others: inbox.others, total: owed }) : null, activity],
          right: [goals.length || done.length ? h(Panel, { key: 'goals', title: 'Goals', count: goals.length || undefined }, h('div', { className: 'dmp-rows' }, [...goals, ...done].map(c => h(GoalRow, { key: c.id, chat: c })))) : null],
        }),
        Cols({
          left: [h(Panel, { key: 'use', title: 'daemon\'s model use', hint: used ? 'Share of the weekly quota per day, by who used it: background work, the checker, the Desk that answers chat platforms, memory and learning.' : undefined },
            used ? h(ColumnChart, { days, series: ROLES, format: pct }) : h(Empty, null, 'No model use in the last 14 days. Background work, the checker, the Desk, memory and learning each show here as a share of the weekly quota.'))],
          right: [tokenRows.length ? h(Panel, { key: 'tokens', title: 'Tokens by chat', count: tokens(totalTokens), hint: 'Everything each app chat has sent and received, cached reads included.' },
            h(BarList, { rows: tokenRows.slice(0, TOKEN_ROWS).map(c => ({ key: c.id, label: c.title, value: c.usage.total, title: chatMeta(c), onClick: () => openChat(c.id) })), format: tokens })) : null],
        }),
        h(Panel, { title: 'Latest', side: h(Button, { variant: 'ghost', size: 'sm', onClick: () => openPage('daemon-runs') }, 'All in Runs') },
          runs.data.events.length ? h(Feed, { events: runs.data.events, limit: FEED_ROWS }) : h(Empty, null, 'Nothing recorded yet.')))
    }

    // ---- client/inbox.js
    // Inbox: what waits on the owner, most urgent first. daemon's question and approval cards with their own
    // buttons (a press goes to the owner's web chat, where daemon answers), app chats waiting on an answer,
    // problems (failing checks, failed work, health), then anything else waiting (parked work, pairings).
    // A section with nothing in it is left out rather than shown empty.
    const NEED_TONE = { question: 'info', approval: 'warning', parked: 'warning', failed: 'danger', pairing: 'info', incident: 'danger' }
    const NEED_LABEL = { incident: 'failing check', failed: 'failed work', parked: 'parked', pairing: 'pairing' }
    /** Where the owner deals with a need of each kind: the page that holds it. */
    const NEED_PAGE = { incident: ['daemon-automations', 'Automations'], failed: ['daemon-runs', 'Runs'], parked: ['daemon-runs', 'Runs'] }
    const PROBLEM_KINDS = new Set(['incident', 'failed'])

    function Card({ card, onDone }) {
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const press = async (b) => {
        setBusy(b.id); setError('')
        try { await api('press', { method: 'POST', body: JSON.stringify({ button: b.id }) }); onDone('Pressed "' + b.label + '". daemon answers in your web chat.') } catch (err) { setError(err.message); setBusy('') }
      }
      return h('div', { className: 'dmp-row dmp-rise' }, h('div', { className: 'dmp-row-main', style: { gap: 6 } },
        h('div', { className: 'dmp-row-title' }, h(Tag, { tone: card.purpose === 'question' ? 'info' : 'warning' }, card.purpose === 'question' ? 'question' : 'decision'), h('span', { className: 'dmp-meta' }, THREAD(card.threadId) + ' · ' + ago(card.at))),
        h('p', { className: 'dmp-text' }, card.text),
        h('div', { className: 'dmp-acts' }, card.buttons.map((b, i) => h(Button, { key: b.id, variant: i === 0 ? 'primary' : 'outline', size: 'sm', disabled: busy !== '', onClick: () => void press(b) }, busy === b.id ? 'Sending' : b.label))),
        error ? h('p', { className: 'dmp-msg err', role: 'alert' }, error) : null))
    }

    /** Something waiting that is not a card: what it is, since when, why, and the page that deals with it. */
    function NeedRow({ need }) {
      const go = NEED_PAGE[need.kind]
      // The tag already says parked or failed; the kernel's detail repeats it.
      const detail = need.detail.replace(/^(parked|failed): /, '')
      return h('div', { className: 'dmp-row dmp-rise' },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: PROBLEM_KINDS.has(need.kind) ? 'error' : 'warning', size: 8 })),
        h('div', { className: 'dmp-row-main' },
          h('div', { className: 'dmp-row-title' }, h('span', null, need.title), h(Tag, { tone: NEED_TONE[need.kind] || 'neutral' }, NEED_LABEL[need.kind] || need.kind)),
          h('span', { className: 'dmp-row-meta dmp-clamp', title: need.detail }, detail),
          h('span', { className: 'dmp-meta' }, 'since ' + ago(need.since))),
        go ? h('span', { className: 'dmp-row-side' }, h(Button, { variant: 'outline', size: 'sm', onClick: () => openPage(go[0]) }, 'Open ' + go[1])) : null)
    }

    function HealthRow({ problem }) {
      return h('div', { className: 'dmp-row dmp-rise' },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: 'error', size: 8 })),
        h('div', { className: 'dmp-row-main' },
          h('div', { className: 'dmp-row-title' }, h('span', null, problem.text), h(Tag, { tone: 'danger' }, 'health')),
          h('span', { className: 'dmp-row-meta' }, problem.kind)))
    }

    function InboxPage() {
      const { data: board, error, reload } = usePoll('board', 5000)
      const chats = useChats()
      const [note, setNote] = useState('')
      if (!board) return h(Skeleton, { title: 'Inbox', error })
      const { health, paused } = board.inbox
      const { cards, others } = waiting(board)
      const asking = chats.filter(c => c.asks > 0)
      const problems = others.filter(n => PROBLEM_KINDS.has(n.kind))
      const rest = others.filter(n => !PROBLEM_KINDS.has(n.kind))
      const problemCount = problems.length + health.length
      const sub = [
        cards.length ? plural(cards.length, 'answer') + ' needed' : null,
        asking.length ? plural(asking.length, 'chat') + ' asking' : null,
        problemCount ? plural(problemCount, 'problem') : null,
        rest.length ? rest.length + ' also waiting' : null,
      ].filter(Boolean).join(' · ')
      const empty = !cards.length && !asking.length && !problemCount && !rest.length
      return h(Page, { title: 'Inbox', sub: empty ? 'Nothing waits on you.' : sub, at: board.at, onRefresh: () => void reload() },
        paused ? h('div', { className: 'dmp-banner', role: 'status' }, 'daemon is paused: nothing is sent until you resume it (/resume in chat).') : null,
        note ? h('p', { className: 'dmp-msg', role: 'status' }, note) : null,
        empty ? h(AllClear, { title: 'Nothing waits on you' }, 'Questions, approvals and proposals from daemon and your chats land here. No checks are failing and everything is healthy.') : null,
        cards.length ? h(Panel, { title: 'Needs your answer', count: cards.length },
          h('div', { className: 'dmp-rows' }, cards.map(c => h(Card, { key: c.itemId, card: c, onDone: (t) => { setNote(t); void reload() } })))) : null,
        asking.length ? h(Panel, { title: 'Chats asking you', count: asking.length },
          h('div', { className: 'dmp-rows' }, asking.map(c => h(ChatRow, { key: c.id, chat: c })))) : null,
        problemCount ? h(Panel, { title: 'Problems', count: problemCount, hint: 'A failing check stays here until it passes again; failed work stays for a week.' },
          h('div', { className: 'dmp-rows' }, health.map((p, i) => h(HealthRow, { key: 'h' + i, problem: p })), problems.map(n => h(NeedRow, { key: n.kind + n.ref, need: n })))) : null,
        rest.length ? h(Panel, { title: 'Also waiting', count: rest.length },
          h('div', { className: 'dmp-rows' }, rest.map(n => h(NeedRow, { key: n.kind + n.ref, need: n })))) : null,
        !empty && !problemCount ? h('p', { className: 'dmp-meta', role: 'status' }, h(StateDot, { state: 'done', size: 8 }), ' No checks are failing and everything is healthy.') : null)
    }

    // ---- client/runs.js
    // Runs: daemon's background work running now with the worker's own words, what finished lately with
    // its files to download, and a feed of what daemon did.
    STYLES.push(`
    .dmp-prog { margin: 4px 0 0; padding: 8px 10px; list-style: none; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-interactive-bg-hover); display: flex; flex-direction: column; gap: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
    .dmp-prog time { margin-right: 8px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
    `)

    /** Fetches a Ticket's files as a .zip and hands it to the browser. */
    async function downloadFiles(ticketId) {
      const res = await fetch('/api/daemon/files?ticket=' + encodeURIComponent(ticketId), { credentials: 'same-origin', signal: AbortSignal.timeout(120000) })
      if (!res.ok) {
        let body = {}
        try { body = await res.json() } catch {}
        throw new Error(body.error || ('HTTP ' + res.status))
      }
      const blob = await res.blob()
      const name = (/filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '') || [])[1] || 'daemon-work.zip'
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = name
      document.body.append(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60000)
      return name + ' (' + Math.max(1, Math.round(blob.size / 1024)) + ' KB, ' + (res.headers.get('x-daemon-files') || '?') + ' files)'
    }

    function Run({ run, onNote }) {
      const [busy, setBusy] = useState(false)
      const get = async () => {
        setBusy(true)
        try { onNote({ text: 'Downloaded ' + await downloadFiles(run.ticketId), tone: 'ok' }) } catch (err) { onNote({ text: err.message, tone: 'err' }) } finally { setBusy(false) }
      }
      const leg = run.leg ? 'leg ' + run.leg.number + (run.leg.endedAt ? '' : ', started ' + ago(run.leg.startedAt)) : 'not started'
      const dot = STAGE_DOT[run.stage] || 'idle'
      return h('div', { className: 'dmp-row dmp-rise' },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: dot, size: dot === 'ongoing' ? 12 : 8 })),
        h('div', { className: 'dmp-row-main' },
          h('div', { className: 'dmp-row-title' }, h('span', null, run.title), h(Tag, { tone: STAGE_TONE[run.stage] || 'neutral' }, run.stage)),
          h('span', { className: 'dmp-row-meta' }, run.class + ' on ' + run.site + ' · ' + leg + ' · asked ' + ago(run.createdAt) + (run.reason ? ' · ' + run.reason : '')),
          run.progress.length ? h('ol', { className: 'dmp-prog', 'aria-label': 'What the worker says' }, run.progress.map((p, i) => h('li', { key: i }, h('time', { dateTime: p.at }, clock(p.at)), p.text))) : null,
          run.lastReport ? h('p', { className: 'dmp-text dmp-meta dmp-clamp', title: run.lastReport.summary }, run.lastReport.summary) : null),
        run.files ? h('span', { className: 'dmp-row-side' }, h(Button, { variant: 'outline', size: 'sm', disabled: busy, onClick: () => void get() }, busy ? 'Packing' : 'Download files')) : null)
    }

    const FEED_TOPICS = [
      { value: 'all', label: 'All' }, { value: 'work', label: 'Work' }, { value: 'machines', label: 'Machines' }, { value: 'daemon', label: 'daemon' },
    ]
    const RUNS_FEED_ROWS = 25

    function RunsPage() {
      const { data, error, reload } = usePoll('runs', 4000)
      const [note, setNote] = useState({ text: '', tone: '' })
      const [topic, setTopic] = useState('all')
      const [feedRows, setFeedRows] = useState(RUNS_FEED_ROWS)
      if (!data) return h(Skeleton, { title: 'Runs', error })
      const waitingOnOwner = data.live.filter(r => r.stage === 'waiting-person' || r.stage === 'parked').length
      const events = topic === 'all' ? data.events : data.events.filter(e => topicOf(e.kind) === topic)
      const feed = h(Panel, { key: 'feed', title: 'What daemon did', side: h(Filters, { options: FEED_TOPICS, value: topic, onChange: (t) => { setTopic(t); setFeedRows(RUNS_FEED_ROWS) }, label: 'Show' }) },
        events.length ? h(Feed, { events, limit: feedRows, onMore: () => setFeedRows(n => n + RUNS_FEED_ROWS) }) : h(Empty, null, topic === 'all' ? 'Nothing recorded yet.' : 'Nothing of this kind lately.'))
      return h(Page, { title: 'Runs', sub: data.live.length === 0 ? 'Nothing is running.' : data.live.length + ' running or waiting' + (waitingOnOwner ? ' · ' + waitingOnOwner + ' waiting on you' : ''), at: data.at, onRefresh: () => void reload() },
        h(Note, { note }),
        data.live.length
          ? h(Panel, { title: 'Now', count: data.live.length }, h('div', { className: 'dmp-rows' }, data.live.map(r => h(Run, { key: r.ticketId, run: r, onNote: setNote }))))
          : h(AllClear, { title: 'Nothing running', mark: data.recent.length ? 'done' : 'idle' }, (data.recent.length ? '' : 'Nothing has finished yet either. ') + "Ask daemon for something as a background task and it shows here, with the worker's own words as it goes."),
        data.recent.length
          ? h('div', { className: 'dmp-cols even' },
            h(Panel, { title: 'Finished lately', count: data.recent.length },
              h('div', { className: 'dmp-rows' }, data.recent.map(r => h(Run, { key: r.ticketId, run: r, onNote: setNote })))),
            feed)
          : feed)
    }

    // ---- client/activity.js
    // Activity: where the model use went and what work daemon did. daemon's quota per day by who used it,
    // the app's chats by tokens, every piece of work with its timeline, and the week's scorecard.
    STYLES.push(`
    .dmp-work { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; align-items: start; }
    .dmp-trace { position: sticky; top: 0; display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
    .dmp-trace ol { position: relative; margin: 4px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; }
    .dmp-trace ol::before { content: ""; position: absolute; left: 47px; top: 6px; bottom: 6px; width: 1px; background: var(--dsw-alias-border-l3); }
    .dmp-trace li { position: relative; display: grid; grid-template-columns: 40px 1fr; gap: 16px; font-size: 12px; line-height: 18px; }
    .dmp-trace li::before { content: ""; position: absolute; left: 45px; top: 6px; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
    .dmp-trace time { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
    @media (max-width: 1000px) { .dmp-work { grid-template-columns: 1fr; } .dmp-trace { position: static; } }
    `)

    const WORK_FILTERS = [
      { value: 'all', label: 'All' },
      { value: 'live', label: 'Active' },
      { value: 'ready', label: 'Done' },
      { value: 'failed', label: 'Failed' },
    ]
    const CHAT_ROWS = 15

    function workMatches(filter, t) {
      if (filter === 'all') return true
      if (filter === 'live') return STAGE_DOT[t.stage] === 'ongoing' || STAGE_DOT[t.stage] === 'warning' || t.stage === 'queued'
      if (filter === 'failed') return t.stage === 'failed' || t.stage === 'stopped'
      return t.stage === filter
    }

    function Trace({ ticket }) {
      const [trace, setTrace] = useState(null)
      const [error, setError] = useState('')
      useEffect(() => {
        let live = true
        setTrace(null); setError('')
        api('trace?q=' + encodeURIComponent(ticket.ticketId)).then(t => { if (live) setTrace(t) }, err => { if (live) setError(err.message) })
        return () => { live = false }
      }, [ticket.ticketId])
      return h('aside', { className: 'dmp-trace', 'aria-label': 'Timeline' },
        h('strong', null, ticket.title),
        h('span', { className: 'dmp-meta' }, ticket.class + ' · ' + plural(ticket.legs, 'leg') + ' · ' + ticket.requester + (ticket.reason ? ' · ' + ticket.reason : '')),
        ticket.lastReport ? h('p', { className: 'dmp-text' }, ticket.lastReport.summary) : null,
        error ? h('p', { className: 'dmp-msg err' }, error) : !trace ? h('span', { className: 'dmp-skel', style: { height: 80 } })
          : h('ol', null, trace.steps.map((s, i) => h('li', { key: i }, h('time', { dateTime: s.at, title: s.at }, clock(s.at)), h('span', null, s.text)))))
    }

    function ChatTable({ chats }) {
      const rows = chats.filter(c => c.usage && c.usage.total > 0).sort((a, b) => b.usage.total - a.usage.total).slice(0, CHAT_ROWS)
      if (rows.length === 0) return h(Empty, null, 'No chat has used the model yet.')
      return h('div', { className: 'dmp-table-wrap' }, h('table', { className: 'dmp-table' },
        h('thead', null, h('tr', null, ['Chat', 'Mode', 'Model', 'New input', 'Cached', 'Output', 'Total', 'Active'].map(c => h('th', { key: c }, c)))),
        h('tbody', null, rows.map(c => h('tr', { key: c.id, className: 'dmp-click', tabIndex: 0, onClick: () => openChat(c.id), onKeyDown: e => { if (e.key === 'Enter') openChat(c.id) } },
          h('td', { style: { maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.running ? h(StateDot, { state: 'ongoing', size: 10 }) : null, c.running ? ' ' : null, c.title),
          h('td', null, c.preset || ''), h('td', null, c.model || ''),
          h('td', null, tokens(c.usage.fresh)), h('td', null, tokens(c.usage.cached)), h('td', null, tokens(c.usage.output)),
          h('td', null, h('b', null, tokens(c.usage.total))), h('td', null, ago(c.updatedAt)))))))
    }

    function ActivityPage() {
      const { data: board, error, reload } = usePoll('board', 5000)
      const chats = useChats()
      const [open, setOpen] = useState(null)
      const [filter, setFilter] = useState('all')
      if (!board) return h(Skeleton, { title: 'Activity', error })
      const { header, tickets, usage, scorecard } = board.activity
      const days = lastDays(usage, 14)
      const week = days.slice(-7).reduce((n, d) => n + d.total, 0)
      const before = days.slice(0, 7).reduce((n, d) => n + d.total, 0)
      const today = usage.find(u => u.day === days[days.length - 1].key)
      const used = chats.filter(c => c.usage && c.usage.total > 0)
      const shown = tickets.filter(t => workMatches(filter, t))
      const selected = shown.find(t => t.ticketId === open) || null
      return h(Page, { title: 'Activity', sub: 'Model use, chats and work, measured from daemon\'s own records and the app\'s chats.', at: board.at, onRefresh: () => void reload() },
        h(Stats, { items: [
          { label: 'Quota today', value: pct(header.spend.pct), note: plural(today ? today.requests : 0, 'model request') + (header.spend.capPct === null ? '' : ' · cap ' + header.spend.capPct + '%') },
          { label: 'Last 7 days', value: pct(week), note: pct(before) + ' the 7 days before' },
          { label: 'Tokens in app chats', value: tokens(used.reduce((n, c) => n + c.usage.total, 0)), note: plural(used.length, 'chat') },
          { label: 'Messages to people today', value: String(header.attention.total), unit: '/ ' + header.attention.target, note: header.attention.unprompted + ' nobody asked for' },
          { label: 'Messages held', value: String(header.held.held + header.held.digest), note: header.held.digest + ' kept for the digest' },
        ] }),
        h(Panel, { title: 'daemon\'s model use, last 14 days', hint: 'Share of the weekly quota per day. Hover a day for who used it; Table shows every number.' },
          h(ColumnChart, { days, series: ROLES, format: pct, height: 200 })),
        h(Panel, { title: 'App chats by tokens', count: used.length || undefined, hint: 'New input is what the model read fresh; cached is what it re-read from its cache, which costs less.' },
          h(ChatTable, { chats })),
        h(Panel, { title: 'Work', count: tickets.length, side: h(SegmentedControl, { id: 'dmp-work-filter', value: filter, options: WORK_FILTERS, onChange: setFilter, label: 'Show work' }) },
          shown.length ? h('div', { className: 'dmp-work' },
            h('div', { className: 'dmp-rows', role: 'list' }, shown.map(t => h('button', {
              key: t.ticketId, type: 'button', className: 'dmp-row', 'aria-pressed': open === t.ticketId, onClick: () => setOpen(open === t.ticketId ? null : t.ticketId),
            },
            h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: STAGE_DOT[t.stage] || 'idle', size: STAGE_DOT[t.stage] === 'ongoing' ? 12 : 8 })),
            h('span', { className: 'dmp-row-main' },
              h('span', { className: 'dmp-row-title' }, h('span', null, t.title)),
              h('span', { className: 'dmp-row-meta' }, t.stage + ' · ' + t.class + ' · ' + ago(t.createdAt)),
              t.lastReport ? h('span', { className: 'dmp-row-meta dmp-clamp' }, t.lastReport.summary) : null)))),
            selected ? h(Trace, { ticket: selected }) : h('aside', { className: 'dmp-trace' }, h('span', { className: 'dmp-meta' }, 'Pick a piece of work to see its timeline.')))
            : h(Empty, null, tickets.length ? 'Nothing here with this filter.' : 'No work yet.')),
        h(Panel, { title: 'This week' }, h('pre', null, scorecard)))
    }

    // ---- client/learning.js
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

    // ---- client/automations.js
    // Automations: what daemon does on its own. Routines (scheduled work), watches (checks by code that
    // cost no model call while nothing changes) and the built-in self-checks, incidents they opened, and
    // house rules. Each can be switched off here; new ones are asked for in a chat.
    STYLES.push(`
    .dmp-ask { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; padding: 12px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); font-size: 13px; line-height: 20px; }
    .dmp-ask > span { flex: 1 1 260px; color: var(--dsw-alias-label-secondary); }
    .dmp-watches { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }
    .dmp-watch { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); }
    .dmp-watch[data-state="failing"] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent); }
    .dmp-watch-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .dmp-watch-head > span:nth-child(2) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
    `)

    const WATCH_DOT = { ok: 'done', failing: 'error', unknown: 'idle', pending: 'idle' }
    const ASK_EXAMPLES = [
      'Every weekday at 7:30, brief me on my day',
      'Tell me when the daemon tests fail',
      'Every Sunday evening, summarise my week',
    ]

    /** "once at <ISO>" from the kernel, in local words. */
    function timing(text) {
      const once = /^once at (.+)$/.exec(text)
      const date = once ? new Date(once[1]) : null
      return date && !Number.isNaN(date.getTime()) ? 'once, ' + when(date.toISOString()) : text
    }

    function RoutineRow({ r, busy, toggle }) {
      return h('div', { className: 'dmp-row' },
        h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: r.state !== 'on' ? 'idle' : r.last && r.last.status === 'failed' ? 'error' : r.last ? 'done' : 'idle', size: 8 })),
        h('div', { className: 'dmp-row-main' },
          h('div', { className: 'dmp-row-title' }, h('span', null, r.title)),
          h('span', { className: 'dmp-row-meta' }, h('span', { className: 'dmp-chip' }, timing(r.timing)), ' ', r.last ? 'last ' + r.last.status + ' ' + ago(r.last.at) : 'not run yet')),
        r.state === 'not loaded' ? null : h('span', { className: 'dmp-row-side' }, h(Switch, { checked: r.state === 'on', disabled: busy, label: r.title, onChange: next => void toggle('routine', r.id, next) })))
    }

    function WatchCard({ w, busy, toggle }) {
      return h('div', { className: 'dmp-watch dmp-rise', 'data-state': w.on ? w.state : 'off' },
        h('div', { className: 'dmp-watch-head' },
          h(StateDot, { state: w.on ? (WATCH_DOT[w.state] || 'idle') : 'idle', size: 8 }),
          h('span', { title: w.title }, w.title),
          h(Switch, { checked: w.on, disabled: busy, label: w.title, onChange: on => void toggle('watch', w.id, on) })),
        h('span', { className: 'dmp-row-meta' }, (w.on ? w.state : 'off') + ' · ' + w.timing + (w.lastRunAt ? ' · checked ' + ago(w.lastRunAt) : '')),
        w.detail ? h('span', { className: 'dmp-row-meta dmp-clamp', title: w.detail }, w.detail) : null)
    }

    function AutomationsPage() {
      const { data: board, error, reload } = usePoll('board', 5000)
      const [note, setNote] = useState({ text: '', tone: '' })
      const [busy, setBusy] = useState('')
      const [gone, setGone] = useState(false)
      if (!board) return h(Skeleton, { title: 'Automations', error })
      const { brokenRoutines, watches, incidents, houseRules } = board.automations
      const routines = board.automations.routines.filter(r => r.state !== 'not loaded')
      // Routines whose file is gone (one-off runs that already happened, removed files), folded away.
      const unloaded = board.automations.routines.filter(r => r.state === 'not loaded')
      const toggle = async (kind, id, on) => {
        setBusy(kind + id)
        try { const r = await api('switch', { method: 'POST', body: JSON.stringify({ kind, id, on }) }); setNote({ text: r.text, tone: 'ok' }); await reload() } catch (err) { setNote({ text: err.message, tone: 'err' }) } finally { setBusy('') }
      }
      const on = watches.filter(w => w.on)
      const failing = on.filter(w => w.state === 'failing').length
      const open = incidents.filter(i => !i.closedAt).length
      const mine = watches.filter(w => !w.builtIn)
      const builtIn = watches.filter(w => w.builtIn)
      const routinesOn = routines.filter(r => r.state === 'on').length
      const rulesLive = houseRules.filter(r => r.status === 'trial' || r.status === 'active' || r.status === 'kept').length
      return h(Page, { title: 'Automations', sub: 'What daemon does without being asked: on a schedule, when a check fails, and by the rules you taught it.', at: board.at, onRefresh: () => void reload() },
        h(Stats, { items: [
          { label: 'Routines on', value: String(routinesOn), unit: '/ ' + routines.length, note: brokenRoutines.length ? plural(brokenRoutines.length, 'file') + ' not loading' : 'scheduled work', tone: brokenRoutines.length ? 'attention' : undefined },
          { label: 'Watches healthy', value: String(on.filter(w => w.state === 'ok').length), unit: '/ ' + on.length, note: 'checked by code, no model calls' },
          { label: 'Failing', value: String(failing), tone: failing ? 'bad' : undefined, note: failing ? 'see the red cards below' : 'nothing failing' },
          { label: 'Open incidents', value: String(open), tone: open ? 'bad' : undefined, note: plural(incidents.length, 'incident') + ' in 14 days' },
          { label: 'House rules', value: String(rulesLive), note: plural(houseRules.length, 'rule') + ' in all' },
        ] }),
        h('div', { className: 'dmp-ask' },
          h('span', null, 'To add one, ask daemon in a chat. It proposes the file and you press Apply in the Inbox.'),
          ASK_EXAMPLES.map(text => h(Button, { key: text, variant: 'outline', size: 'sm', onClick: () => startChat('daemon', text), title: 'Opens a new daemon chat with this in the box, not sent' }, text))),
        h(Note, { note }),
        h('div', { className: 'dmp-cols' },
          h(Panel, { title: 'Routines', count: routines.length },
            routines.length || brokenRoutines.length ? h('div', { className: 'dmp-rows' },
              routines.map(r => h(RoutineRow, { key: r.id, r, busy: busy !== '', toggle })),
              brokenRoutines.map(b => h('div', { className: 'dmp-row', key: 'broken-' + b.id },
                h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: 'error', size: 8 })), h('div', { className: 'dmp-row-main' }, h('span', null, b.id), h('span', { className: 'dmp-row-meta' }, b.message)))),
              gone ? unloaded.map(r => h(RoutineRow, { key: r.id, r, busy: true, toggle })) : null)
              : h(Empty, null, 'No routines yet.'),
            unloaded.length ? h('div', { className: 'dmp-acts', style: { marginTop: 6 } }, h(Button, { variant: 'ghost', size: 'sm', onClick: () => setGone(!gone), 'aria-expanded': gone },
              gone ? 'Hide finished one-off runs' : 'Show ' + plural(unloaded.length, 'finished one-off run'))) : null),
          h(Panel, { title: 'Incidents', count: incidents.length || undefined },
            incidents.length ? h('div', { className: 'dmp-rows' }, incidents.map(i => h('div', { className: 'dmp-row', key: i.id },
              h('span', { className: 'dmp-row-dot' }, h(StateDot, { state: i.closedAt ? 'done' : 'error', size: 8 })),
              h('div', { className: 'dmp-row-main' }, h('span', null, i.watchId + (i.closedAt ? ' recovered' : ' failing')),
                h('span', { className: 'dmp-row-meta' }, 'opened ' + ago(i.openedAt) + (i.closedAt ? ' · closed ' + ago(i.closedAt) : '') + (i.ticketId ? ' · fix under way' : ''))))))
              : h(Empty, null, 'No incidents in the last 14 days.'))),
        h(Panel, { title: 'Your watches', count: mine.length },
          mine.length ? h('div', { className: 'dmp-watches' }, mine.map(w => h(WatchCard, { key: w.id, w, busy: busy !== '', toggle })))
            : h(Empty, null, 'No watches of your own yet. A watch checks something by code (a page, a test run, a disk) and tells you only when it changes.')),
        h(Panel, { title: 'Built-in checks', count: builtIn.length, hint: 'daemon watching itself: its connections, disk, backups and the machines it works on.' },
          h('div', { className: 'dmp-watches' }, builtIn.map(w => h(WatchCard, { key: w.id, w, busy: busy !== '', toggle })))),
        h(Panel, { title: 'House rules', count: houseRules.length },
          houseRules.length ? h('div', { className: 'dmp-rows' }, houseRules.map(r => h('div', { className: 'dmp-row', key: r.id },
            h('div', { className: 'dmp-row-main' },
              h('div', { className: 'dmp-row-title' }, h('span', null, r.name), h(Tag, { tone: r.status === 'trial' ? 'warning' : r.status === 'active' || r.status === 'kept' ? 'success' : 'neutral' }, r.status)),
              h('span', { className: 'dmp-row-meta' }, r.text)))))
            : h(Empty, null, 'No house rules yet. Correct daemon with /wrong or a thumbs down and it offers one.')))
    }

    // ---- client/media.js
    // Video and audio in a chat's side panel. dsh's document preview opens every file there and picks a
    // renderer by extension (Markdown, code, HTML, PDF, Office, images); this adds one for media files,
    // played from the bytes the preview has already read (up to the host's file size limit).
    const MEDIA_ID = '@daemon/console/media'
    const MEDIA_TYPES = {
      mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
      mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
    }

    STYLES.push(`
    .dmm { box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; height: 100%; min-height: 160px; padding: 16px; }
    .dmm video { display: block; width: 100%; max-height: 100%; border-radius: var(--dsw-radius-sm); background: #000; }
    .dmm audio { width: min(520px, 100%); }
    .dmm .dmp-meta { text-align: center; }
    `)

    /** The media type of the file a preview address names, or undefined when it is not media. */
    function mediaType(resourceAddress) {
      let path = String(resourceAddress || '')
      try { path = decodeURIComponent(path) } catch {}
      const name = path.split(/[?#]/)[0].replace(/\\/g, '/').split('/').pop().toLowerCase()
      return MEDIA_TYPES[name.slice(name.lastIndexOf('.') + 1)]
    }

    function MediaBody({ content, resourceAddress }) {
      const type = mediaType(resourceAddress)
      const data = content && content.kind === 'bytes' ? content.data : null
      const [failed, setFailed] = useState(false)
      const url = useMemo(() => (data && type ? URL.createObjectURL(new Blob([data], { type })) : null), [data, type])
      useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
      useEffect(() => { setFailed(false) }, [url])
      if (!url) return h('div', { className: 'dmm' }, h('p', { className: 'dmp-meta' }, type ? 'Reading the file…' : 'This file is not audio or video.'))
      const media = type.startsWith('video/')
        ? h('video', { key: url, src: url, controls: true, playsInline: true, preload: 'metadata', onError: () => setFailed(true) })
        : h('audio', { key: url, src: url, controls: true, preload: 'metadata', onError: () => setFailed(true) })
      return h('div', { className: 'dmm' }, media,
        failed ? h('p', { className: 'dmp-meta', role: 'alert' }, 'This browser cannot play this file (' + type + '). Download it to play it elsewhere.') : null)
    }

    /** Adds the media renderer to dsh's document preview, when the app has one. */
    function registerMedia(ctx) {
      ctx.inject(['documentPreviews'], (preview) => {
        const extensions = Object.keys(MEDIA_TYPES)
        preview.effect(() => preview.documentPreviews.register({
          id: MEDIA_ID, extensions, binaryExtensions: extensions, priority: 'extension', title: () => 'Player', loading: 'bytes-complete', wrap: false,
        }), 'daemon-console: media preview')
        preview.slots.inject('sidebar.right.tab.document', () => preview.slots.register({ name: 'sidebar.right.tab.document', key: MEDIA_ID }, MediaBody))
      })
    }

    // ---- client/computer.js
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

    // ---- client/register.js
    // Mounts it all in the app: the CSS, Settings > Daemon, and the sidebar pages with their main views.
    const PAGES = [
      { id: 'daemon-overview', order: 1, label: 'Overview', icon: IconLayersOutlineRegular, page: OverviewPage },
      { id: 'daemon-inbox', order: 2, label: 'Inbox', icon: IconQueueOutlineRegular, page: InboxPage },
      { id: 'daemon-runs', order: 3, label: 'Runs', icon: IconPlayOutlineRegular, page: RunsPage },
      { id: 'daemon-activity', order: 4, label: 'Activity', icon: IconGaugeOutlineRegular, page: ActivityPage },
      { id: 'daemon-learning', order: 5, label: 'Learning', icon: IconThinkOutlineRegular, page: LearningPage },
      { id: 'daemon-automations', order: 6, label: 'Automations', icon: IconAlarmClockOutlineRegular, page: AutomationsPage },
      { id: COMPUTER_PAGE, order: 8, label: 'Computer', icon: IconFolderOpenOutlineRegular, page: ComputerPage },
    ]

    exports.inject = ['slots', 'sessions']
    exports.apply = function apply(ctx) {
      app.sessions = ctx.sessions
      // Looked up when used: the workspace service may come up after this plugin.
      app.workspace = () => ctx.get('uiWorkspace')
      app.layout = () => ctx.get('layout')
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.daemonConsole = ''
        style.textContent = STYLES.join('')
        document.head.append(style)
        return () => style.remove()
      }, 'daemon-console: styles')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'daemon',
        order: 1,
        label: () => 'Daemon',
      }, DaemonSection))
      for (const p of PAGES) {
        const Icon = p.icon
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: p.id, order: p.order, label: () => p.label,
        }, ({ size }) => h(Icon, { size })))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: p.id }, p.page))
      }
      registerMedia(ctx)
      registerComputerMenu(ctx)
    }

    return module.exports
  },
})

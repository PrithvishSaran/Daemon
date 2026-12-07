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

/**
 * The panel page: static HTML with inline CSS and JS (no build, no network beyond this server; the
 * CSP allows nothing else). It reads the token from the URL fragment once, keeps it in
 * sessionStorage and removes it from the address bar. Every value from the kernel is set with
 * `textContent`: message text is other people's words and must never become markup.
 */
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>daemon panel</title>
<style>
:root {
  --page: #eef1f4; --ink: #1c2430; --muted: #5b6675; --rule: #cfd6de;
  --signal: #2457c5; --needs: #9a5b00; --fault: #b3261e; --surface: #f7f9fb;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root { --page: #1e242c; --ink: #e3e8ee; --muted: #9aa5b4; --rule: #36404c; --signal: #8fb0ff; --needs: #e3a43a; --fault: #f2857c; --surface: #252c35; color-scheme: dark; }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--page); color: var(--ink);
  font: 15px/1.5 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
}
main { max-width: 46rem; margin: 0 auto; padding: 2.5rem 1rem 4rem; }
.status { display: flex; gap: 1.5rem; align-items: flex-start; justify-content: space-between; }
#sentence {
  margin: 0; font: 350 1.9rem/1.3 "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif;
  letter-spacing: -0.01em; max-width: 34ch;
}
#sentence b { font-weight: 600; }
#sentence .over { color: var(--needs); }
#sentence .halt { color: var(--fault); font-weight: 600; }
#asof { margin: .5rem 0 0; color: var(--muted); font-size: .85rem; }
button {
  font: inherit; font-weight: 600; cursor: pointer; border-radius: 6px; padding: .55rem 1rem;
  border: 1.5px solid var(--fault); color: var(--fault); background: transparent; white-space: nowrap;
}
button.resume { border-color: var(--signal); color: var(--page); background: var(--signal); }
button:focus-visible, input:focus-visible, a:focus-visible { outline: 3px solid var(--signal); outline-offset: 2px; }
button:disabled { opacity: .5; cursor: wait; }
section { margin-top: 2.5rem; }
h2 { font-size: 1.05rem; font-weight: 600; margin: 0 0 .6rem; }
.quiet { color: var(--muted); margin: 0; }
ul { list-style: none; margin: 0; padding: 0; }
.needs li { padding: .7rem 0 .7rem .9rem; border-left: 3px solid var(--needs); margin-bottom: .5rem; background: var(--surface); border-radius: 0 6px 6px 0; }
.needs .what { font-weight: 600; }
.needs .why { color: var(--muted); font-size: .9rem; }
.needs a, .related a { color: var(--signal); }
.health li { color: var(--fault); padding: .2rem 0; }
.chat { max-height: 22rem; overflow-y: auto; margin-bottom: .6rem; }
.chat li { padding: .45rem .7rem; margin: .3rem 0; border-radius: 6px; max-width: 85%; overflow-wrap: anywhere; white-space: pre-wrap; }
.chat li.owner { background: var(--surface); margin-left: auto; }
.chat li.daemon { border: 1px solid var(--rule); }
.chat .meta { display: block; color: var(--muted); font-size: .8rem; margin-top: .2rem; }
.chat button { margin: .35rem .35rem 0 0; border-color: var(--signal); color: var(--signal); }
.chat button.react { border-color: transparent; color: inherit; opacity: .55; padding: 0 .25rem; }
.chat button.react:hover { opacity: 1; }
.rules li { padding: .2rem 0; }
.rules .mode { color: var(--muted); }
.would li { padding: .55rem 0; border-top: 1px solid var(--rule); }
.would a { color: var(--signal); font-weight: 600; }
.would .why { color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
form { display: flex; gap: .5rem; }
input {
  flex: 1; min-width: 0; font: inherit; padding: .55rem .7rem; border-radius: 6px;
  border: 1px solid var(--rule); background: var(--surface); color: var(--ink);
}
form button { border-color: var(--rule); color: var(--ink); }
#matched { margin: 1rem 0 .4rem; font-weight: 600; }
.trace li { display: grid; grid-template-columns: 4.2rem 5.5rem 1fr; gap: .6rem; padding: .35rem 0; border-top: 1px solid var(--rule); }
.trace time, .trace .kind { color: var(--muted); font-size: .88rem; }
.trace .text { overflow-wrap: anywhere; }
.related li { padding: .2rem 0; }
#error { color: var(--fault); margin-top: 1rem; }
.plats > li { padding: .6rem 0; border-top: 1px solid var(--rule); }
.plat-head { display: flex; align-items: center; gap: .8rem; }
.plat-head b { min-width: 5.5rem; }
.plat-state { flex: 1; color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
.plat-state.on { color: var(--ink); }
.plat-state.bad { color: var(--fault); }
.plat-head button, .plat-actions button:not(.resume) { border-color: var(--rule); color: var(--ink); padding: .35rem .8rem; }
form.plat-form { display: grid; gap: .75rem; margin: .8rem 0 .3rem; padding: .9rem; background: var(--surface); border-radius: 6px; }
.plat-form label { display: grid; gap: .25rem; font-size: .9rem; color: var(--muted); }
.plat-form label.plat-on { display: flex; align-items: center; gap: .5rem; color: var(--ink); font-size: 1rem; }
.plat-form input[type=checkbox] { flex: none; width: 1.1rem; height: 1.1rem; accent-color: var(--signal); }
.plat-form details { font-size: .9rem; }
.plat-form summary { cursor: pointer; color: var(--signal); }
.plat-form ol { margin: .4rem 0 0; padding-left: 1.3rem; }
.plat-form ol li { padding: .15rem 0; overflow-wrap: anywhere; }
.plat-actions { display: flex; gap: .5rem; }
.plat-msg { margin: 0; color: var(--fault); font-size: .9rem; }
.plat-msg:empty { display: none; }
#plat-note { margin: .6rem 0 0; }
@media (max-width: 560px) {
  .status { flex-direction: column; }
  #sentence { font-size: 1.5rem; }
  .trace li { grid-template-columns: 3.6rem 1fr; }
  .trace .kind { display: none; }
}
</style>
</head>
<body>
<main>
  <div class="status">
    <div>
      <p id="sentence" aria-live="polite">Reading the kernel…</p>
      <p id="asof"></p>
    </div>
    <button id="pause" type="button" hidden>Pause everything</button>
  </div>
  <p id="error" role="alert" hidden></p>

  <section aria-labelledby="needs-h">
    <h2 id="needs-h">Needs you</h2>
    <ul class="needs" id="needs"></ul>
    <p class="quiet" id="needs-none" hidden>Nothing needs you.</p>
  </section>

  <section aria-labelledby="health-h">
    <h2 id="health-h">Health</h2>
    <ul class="health" id="health"></ul>
    <p class="quiet" id="health-none" hidden>Everything is running.</p>
  </section>

  <section aria-labelledby="review-h" id="review" hidden>
    <h2 id="review-h">Would accept</h2>
    <ul class="rules" id="rules"></ul>
    <ul class="would" id="would"></ul>
    <p class="quiet" id="would-none" hidden>Nothing in observe mode would have been accepted this week.</p>
  </section>

  <section aria-labelledby="chat-h" id="chat-section" hidden>
    <h2 id="chat-h">Chat</h2>
    <ul class="chat" id="chat" aria-live="polite"></ul>
    <form id="say">
      <input id="said" name="said" autocomplete="off" aria-label="Message to daemon" placeholder="Message daemon">
      <button type="submit">Send</button>
    </form>
  </section>

  <section aria-labelledby="trace-h">
    <h2 id="trace-h">What happened</h2>
    <form id="search">
      <input id="q" name="q" autocomplete="off" aria-label="Ticket id, message id or a person's name" placeholder="Ticket id, message id or a person's name">
      <button type="submit">Search</button>
    </form>
    <p id="matched" hidden></p>
    <ul class="trace" id="steps"></ul>
    <ul class="related" id="related"></ul>
  </section>

  <section aria-labelledby="plat-h">
    <h2 id="plat-h">Chat platforms</h2>
    <ul class="plats" id="plats"></ul>
    <p class="quiet" id="plat-note" role="status"></p>
    <p class="quiet" id="plat-store"></p>
  </section>
</main>
<script>
(() => {
  let token = ''
  // A link opened on an already-open page only changes the fragment, so adopt a new token then too.
  function takeToken() {
    const fromHash = location.hash.slice(1)
    if (!fromHash) return false
    token = fromHash
    try { sessionStorage.setItem('panel-token', fromHash) } catch {}
    history.replaceState(null, '', location.pathname)
    return true
  }
  if (!takeToken()) { try { token = sessionStorage.getItem('panel-token') || '' } catch {} }
  addEventListener('hashchange', () => { if (takeToken()) refresh() })
  const $ = id => document.getElementById(id)
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n }
  const time = iso => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const when = iso => { const d = new Date(iso); return d.toDateString() === new Date().toDateString() ? time(iso) : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time(iso) }

  async function api(path, init) {
    const res = await fetch(path, { ...init, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status))
    return body
  }
  function showError(message) { $('error').hidden = !message; $('error').textContent = message || '' }

  function sentence(s) {
    const p = $('sentence'); p.replaceChildren()
    const h = s.header
    const add = (text, cls) => p.append(cls === undefined ? text : el('b', cls, text))
    if (s.paused) { add('Paused. ', 'halt') }
    add('Today ')
    add(String(h.attention.unprompted), h.attention.unprompted > h.attention.target ? 'over' : '')
    add(' of ' + h.attention.target + ' unprompted messages reached you, ')
    const capped = h.spend.capPct !== null
    add(h.spend.pct.toFixed(2) + (capped ? ' of ' + h.spend.capPct : '') + ' weekly-%', capped && h.spend.pct >= h.spend.capPct * 0.8 ? 'over' : '')
    add(' spent, ')
    add(h.running + (h.running === 1 ? ' Ticket' : ' Tickets'), '')
    add(' running, ')
    add(String(h.held.held), h.held.held > 0 ? 'over' : '')
    add(' held' + (h.held.digest > 0 ? ' and ' + h.held.digest + ' waiting for the digest.' : '.'))
    $('asof').textContent = 'Updated ' + time(s.at) + '. ' + h.attention.total + ' messages in total today, answers included.'
  }

  function needs(list) {
    const ul = $('needs'); ul.replaceChildren(); $('needs-none').hidden = list.length > 0
    for (const n of list) {
      const li = el('li')
      const what = el('div', 'what')
      if (n.kind === 'parked' || n.kind === 'failed') {
        const a = el('a', '', n.title); a.href = '#'; a.addEventListener('click', e => { e.preventDefault(); search(n.ref) }); what.append(a)
      } else what.textContent = n.title
      li.append(what, el('div', 'why', n.detail + ' (since ' + when(n.since) + ')'))
      ul.append(li)
    }
  }

  function health(list) {
    const ul = $('health'); ul.replaceChildren(); $('health-none').hidden = list.length > 0
    for (const p of list) ul.append(el('li', '', p.text))
  }

  // The would-accept review: each rule's week, then what observe mode would have accepted.
  function review(r) {
    $('review').hidden = r.rules.length === 0
    const rules = $('rules'); rules.replaceChildren()
    for (const x of r.rules) {
      const li = el('li'); li.append(el('b', '', x.id), el('span', 'mode', ' · ' + x.mode + ' · '), x.candidates + ' judged, ' + x.wouldAccept + ' would accept, ' + x.accepted + ' accepted this week')
      rules.append(li)
    }
    const ul = $('would'); ul.replaceChildren(); $('would-none').hidden = r.wouldAccept.length > 0
    for (const w of r.wouldAccept) {
      const li = el('li'); const a = el('a', '', w.title); a.href = '#'; a.addEventListener('click', e => { e.preventDefault(); search(w.triggerId) })
      li.append(a, el('div', 'why', w.rules.join(', ') + ' · ' + w.thread + ' · ' + when(w.at) + ' · "' + w.quote + '"'))
      ul.append(li)
    }
  }

  // The owner's chat: the Thread's history, oldest first; buttons on daemon's open questions.
  let chatShown = ''
  async function chat() {
    try {
      const res = await fetch('/api/chat', { headers: { authorization: 'Bearer ' + token } })
      if (!res.ok) { $('chat-section').hidden = true; return }
      const { messages } = await res.json()
      $('chat-section').hidden = false
      const key = JSON.stringify(messages)
      if (key === chatShown) return
      chatShown = key
      const ul = $('chat'); ul.replaceChildren()
      for (const m of messages) {
        const li = el('li', m.from, m.text)
        li.append(el('span', 'meta', (m.from === 'owner' ? 'You' : 'daemon') + ' · ' + when(m.at) + (m.from === 'daemon' && m.state !== 'sent' ? ' · ' + m.state : '')))
        for (const b of m.buttons) {
          const btn = el('button', '', b.label); btn.type = 'button'
          btn.addEventListener('click', () => post({ button: b.id }))
          li.append(btn)
        }
        if (m.from === 'daemon') {
          for (const [value, label] of [['up', '👍'], ['down', '👎']]) {
            const btn = el('button', 'react', label); btn.type = 'button'; btn.title = value === 'up' ? 'Helpful' : 'Wrong'
            btn.addEventListener('click', () => post({ reaction: m.id + ':' + value }))
            li.append(btn)
          }
        }
        ul.append(li)
      }
      ul.scrollTop = ul.scrollHeight
    } catch {}
  }
  async function post(body) {
    const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/[^A-Za-z0-9-]/g, '')
    try { await api('/api/chat', { method: 'POST', body: JSON.stringify({ id, ...body }) }); showError(''); chat() } catch (e) { showError(e.message) }
  }

  function pauseButton(paused) {
    const b = $('pause'); b.hidden = false; b.disabled = false
    b.textContent = paused ? 'Resume' : 'Pause everything'
    b.className = paused ? 'resume' : ''
    b.dataset.paused = String(paused)
  }

  let shown = ''
  async function refresh() {
    if (!token) { showError('Open the panel with the link it printed when it started; that link carries the key.'); return }
    try {
      const s = await api('/api/state')
      sentence(s); pauseButton(s.paused); showError('')
      // Redraw a list only when it changed, so a poll never steals focus from a link.
      const key = JSON.stringify([s.needs, s.health, s.review])
      if (key !== shown) { shown = key; needs(s.needs); health(s.health); review(s.review) }
    } catch (e) { showError(e.message) }
  }

  async function search(q) {
    $('q').value = q
    try {
      const t = await api('/api/trace?q=' + encodeURIComponent(q))
      $('matched').hidden = false
      $('matched').textContent = t.matched || 'Nothing matches "' + q + '". Try a Ticket id, a message id or a person\\'s name.'
      const steps = $('steps'); steps.replaceChildren()
      for (const s of t.steps) {
        const li = el('li'); const tm = el('time', '', when(s.at)); tm.dateTime = s.at
        li.append(tm, el('span', 'kind', s.kind), el('span', 'text', s.text)); steps.append(li)
      }
      const rel = $('related'); rel.replaceChildren()
      for (const r of t.related) {
        const a = el('a', '', r.title); a.href = '#'; a.addEventListener('click', e => { e.preventDefault(); search(r.ref) })
        const li = el('li'); li.append(a); rel.append(li)
      }
      showError('')
    } catch (e) { showError(e.message) }
  }

  // Chat platforms: tokens go in through password fields and are never sent back; a poll never
  // redraws while a form is open.
  let platView = null, platOpen = null, platShown = ''
  async function platforms() {
    if (platOpen) return
    try {
      const v = await api('/api/platforms')
      const key = JSON.stringify(v)
      if (key !== platShown) { platShown = key; platView = v; drawPlatforms() }
    } catch {}
  }
  function drawPlatforms() {
    const v = platView; if (!v) return
    $('plat-store').textContent = 'Tokens are kept in ' + v.credentialsFile + ' and are never shown here.'
    const ul = $('plats'); ul.replaceChildren()
    for (const p of v.platforms) {
      const li = el('li')
      const head = el('div', 'plat-head')
      const bad = p.state.startsWith('stopped')
      const missing = p.secrets.some(s => !s.set)
      const stateText = p.enabled ? p.state : (missing ? 'off, not set up' : 'off')
      const btn = el('button', '', platOpen === p.id ? 'Close' : (p.enabled || !missing ? 'Edit' : 'Set up')); btn.type = 'button'
      btn.setAttribute('aria-expanded', String(platOpen === p.id))
      btn.addEventListener('click', () => { platOpen = platOpen === p.id ? null : p.id; drawPlatforms(); if (platOpen === null) platforms() })
      head.append(el('b', '', p.label), el('span', 'plat-state' + (bad ? ' bad' : p.enabled ? ' on' : ''), stateText), btn)
      li.append(head)
      if (platOpen === p.id) li.append(platformForm(p))
      ul.append(li)
    }
  }
  function platformForm(p) {
    const f = el('form', 'plat-form'); f.noValidate = true
    const how = el('details'); const ol = el('ol')
    for (const step of p.steps) ol.append(el('li', '', step))
    how.append(el('summary', '', 'How to set up ' + p.label), ol); f.append(how)
    const fields = []
    for (const fld of p.fields) {
      const lab = el('label', '', fld.label); const i = el('input'); i.type = fld.type === 'number' ? 'number' : 'text'; i.autocomplete = 'off'
      const cur = p.settings[fld.path.join('.')]
      i.value = cur === undefined || cur === null ? '' : Array.isArray(cur) ? cur.join(', ') : String(cur)
      lab.append(i); f.append(lab); fields.push([fld, i, i.value])
    }
    const secrets = []
    for (const s of p.secrets) {
      const lab = el('label', '', s.label + (s.set ? ' (saved)' : ' (not set)')); const i = el('input')
      i.type = 'password'; i.autocomplete = 'new-password'; i.spellcheck = false
      i.placeholder = s.set ? 'Leave empty to keep the saved one' : 'Paste it here' + (s.hint ? ' (' + s.hint + ')' : '')
      lab.append(i); f.append(lab); secrets.push([s, i])
    }
    const on = el('label', 'plat-on'); const cb = el('input'); cb.type = 'checkbox'
    cb.checked = p.enabled || p.secrets.some(s => !s.set)
    on.append(cb, 'Connected'); f.append(on)
    const save = el('button', 'resume', 'Save'); save.type = 'submit'
    const cancel = el('button', '', 'Cancel'); cancel.type = 'button'
    cancel.addEventListener('click', () => { platOpen = null; drawPlatforms(); platforms() })
    const row = el('div', 'plat-actions'); row.append(save, cancel)
    const msg = el('p', 'plat-msg'); msg.setAttribute('role', 'alert')
    f.append(row, msg)
    f.addEventListener('submit', async e => {
      e.preventDefault()
      const body = { platform: p.id }
      if (cb.checked !== p.enabled) body.enabled = cb.checked
      const settings = {}
      for (const [fld, i, was] of fields) {
        if (i.value === was) continue
        let value = i.value.trim()
        if (fld.type === 'number') value = Number(value)
        if (fld.type === 'list') value = value.split(',').map(x => x.trim()).filter(Boolean)
        let at = settings
        fld.path.slice(0, -1).forEach(k => { at = at[k] = at[k] || {} })
        at[fld.path[fld.path.length - 1]] = value
      }
      if (Object.keys(settings).length) body.settings = settings
      const typed = {}
      for (const [s, i] of secrets) if (i.value.trim()) typed[s.key] = i.value.trim()
      if (Object.keys(typed).length) body.secrets = typed
      save.disabled = true; msg.textContent = ''
      try {
        const r = await api('/api/platforms', { method: 'POST', body: JSON.stringify(body) })
        for (const [, i] of secrets) i.value = ''
        $('plat-note').textContent = r.text
        platOpen = null; platShown = ''; await platforms()
      } catch (err) { msg.textContent = err.message; save.disabled = false }
    })
    return f
  }

  $('say').addEventListener('submit', e => { e.preventDefault(); const t = $('said').value.trim(); if (t) { $('said').value = ''; post({ text: t }) } })
  $('search').addEventListener('submit', e => { e.preventDefault(); const q = $('q').value.trim(); if (q) search(q) })
  $('pause').addEventListener('click', async () => {
    const b = $('pause'); b.disabled = true
    try { const r = await api('/api/pause', { method: 'POST', body: JSON.stringify({ paused: b.dataset.paused !== 'true' }) }); pauseButton(r.paused); refresh() }
    catch (e) { showError(e.message); b.disabled = false }
  })
  refresh()
  chat()
  platforms()
  setInterval(refresh, 5000)
  setInterval(platforms, 5000)
  setInterval(chat, 2000)
})()
</script>
</body>
</html>
`

// The parts of the page that answer a click: the install command per system, and the nine modes.
(() => {
  const $ = id => document.getElementById(id)
  const cmd = $('cmd'), copy = $('copy')
  const base = cmd.textContent.match(/https:\S+\/download\//)[0]
  const commands = { win: `irm ${base}get.ps1 | iex`, linux: `curl -fsSL ${base}get.sh | sh` }
  const buttons = [...document.querySelectorAll('.os button')]
  const pick = os => {
    cmd.textContent = commands[os]
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.os === os)))
  }
  buttons.forEach(b => b.addEventListener('click', () => pick(b.dataset.os)))
  if (/Linux|X11/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)) pick('linux')
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(cmd.textContent); copy.textContent = 'Copied' } catch { getSelection().selectAllChildren(cmd); copy.textContent = 'Selected' }
    setTimeout(() => { copy.textContent = 'Copy' }, 1600)
  })

  const MODES = [
    ['daemon', 'Changing daemon itself, or work that needs every tool.', 'Tell me when the shop stops answering, and restart it if it does.'],
    ['Chat', 'Talk, questions and planning, answered with interactive cards and the web.', 'Help me plan next week around the two deadlines.'],
    ['Code', 'Building and fixing software: shell, files, plans and subagents.', 'The login test fails on Windows only. Find out why and fix it.'],
    ['Review', 'Read-only review, with findings by file and line.', 'Review the last commit. What could break in production?'],
    ['Research', 'Web and file research with sources.', 'Compare three ways to back up Postgres, with links.'],
    ['Ops', 'Machines and services, routines and watches. It asks before changing anything.', 'Why is the disk on the server filling up?'],
    ['Batch', 'Writes code that calls its tools in batches, for many small steps.', 'Rename these 400 photos by date and place.'],
    ['Terminal', 'Persistent shell sessions with a lean prompt.', 'Keep the build running and tell me when it is through.'],
    ['Builder', 'Plugins, modes and skills for daemon itself.', 'Make a mode for writing release notes.'],
  ]
  const tabs = $('tabs'), panel = $('mode')
  const [title, what, ask] = panel.children
  const show = i => {
    ;[...tabs.children].forEach((b, j) => { b.setAttribute('aria-selected', String(i === j)); b.tabIndex = i === j ? 0 : -1 })
    ;[title.textContent, what.textContent, ask.textContent] = MODES[i]
  }
  MODES.forEach(([name], i) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: name })
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-controls', 'mode')
    b.addEventListener('click', () => show(i))
    tabs.append(b)
  })
  tabs.addEventListener('keydown', e => {
    const at = [...tabs.children].indexOf(document.activeElement)
    const by = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key]
    if (at < 0 || !by) return
    e.preventDefault()
    const to = (at + by + MODES.length) % MODES.length
    show(to)
    tabs.children[to].focus()
  })
  show(5)
})()

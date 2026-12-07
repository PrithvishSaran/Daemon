// Browser half of @daemon/openui, hand-written in dsh's client bundle format
// (window.__ModuleLoader__.load + an injected require), so it needs no build step.
// show_ui cards in the chat. Each card is an interactive OpenUI program drawn in a sandboxed iframe
// (dsh's chat runs React 18; the card runs React 19 and OpenUI). The iframe has an opaque origin, so it
// cannot load the renderer itself: the page fetches lib/renderer.{js,css} once from the host row
// (/api/daemon-openui/, behind dsh's own session) and posts them in.
//   - While a turn runs, the show_ui tool row draws the card as the model writes it.
//   - Once the turn completes, dsh folds its steps away, so the turn's cards are drawn again under the
//     reply (`conversation.chat.turnTail`), from one hidden chat node per successful call.
// Buttons that talk back send the owner's next message through the conversation's input; links open
// in a new tab.
window.__ModuleLoader__.load({
  id: '@daemon/openui',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState, useSyncExternalStore } = React

    const PREFIX = '/api/daemon-openui/'
    const NODE_KIND = 'daemon-openui-card'
    const MAX_HEIGHT = 4000
    const WAIT_HEIGHT = 96

    const CSS = `
.dmo-cards { display: flex; flex-direction: column; gap: 12px; margin: 4px 0 8px; }
.dmo-card { position: relative; width: 100%; margin: 4px 0 8px; }
.dmo-cards .dmo-card { margin: 0; }
.dmo-frame { display: block; width: 100%; border: 0; background: transparent; transition: opacity .2s; }
.dmo-wait { position: absolute; inset: 0; display: flex; align-items: center; gap: 8px; padding: 0 16px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; }
.dmo-wait-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; animation: dmo-pulse 1.2s ease-in-out infinite; }
@keyframes dmo-pulse { 0%, 100% { opacity: .25 } 50% { opacity: 1 } }
@media (prefers-reduced-motion: reduce) { .dmo-wait-dot { animation: none; } .dmo-frame { transition: none; } }
.dmo-note { margin: 2px 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dmo-note.err { color: var(--dsw-alias-state-error-primary); }
`

    // The card page: a bootstrap that takes the renderer's code from this page and adds it as DOM nodes,
    // so its text never passes through the HTML parser (no </script> escaping to get wrong).
    const BOOTSTRAP = '(' + function () {
      addEventListener('message', function boot(event) {
        var data = event.data
        if (event.source !== parent || !data || data.source !== 'daemon-openui-host' || data.type !== 'boot') return
        removeEventListener('message', boot)
        var style = document.createElement('style')
        style.textContent = data.css
        document.head.appendChild(style)
        var script = document.createElement('script')
        script.textContent = data.js
        document.body.appendChild(script)
      })
      parent.postMessage({ source: 'daemon-openui', type: 'boot' }, '*')
    }.toString() + ')()'
    const PAGE = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
      + '<body><div id="root"></div><script>' + BOOTSTRAP + '</script></body></html>'

    let assets = null
    function loadAssets() {
      if (assets === null) {
        assets = Promise.all(['renderer.js', 'renderer.css'].map(file => fetch(PREFIX + file, { credentials: 'same-origin' }).then((response) => {
          if (!response.ok) throw new Error(file + ' answered ' + response.status)
          return response.text()
        }))).then(([js, css]) => ({ js, css }))
        assets.catch(() => { assets = null })
      }
      return assets
    }

    // dsh marks its dark theme on <body data-ds-dark-theme>.
    const isDark = () => document.body.hasAttribute('data-ds-dark-theme')
    function subscribeTheme(onChange) {
      const observer = new MutationObserver(onChange)
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
      return () => observer.disconnect()
    }

    /**
     * The colour the card sits on: the first opaque background above it. The card page uses it as its
     * canvas, so the card's own panels, buttons and fields are the chat's colour, not a near miss.
     */
    function surfaceBehind(element) {
      for (let at = element; at; at = at.parentElement) {
        const color = getComputedStyle(at).backgroundColor
        if (color && color !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(color)) return color
      }
      return getComputedStyle(document.body).backgroundColor
    }

    function webUrl(text) {
      try {
        const url = new URL(String(text))
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
      } catch {
        return null
      }
    }

    /** Mount the iframe once the card comes near the viewport: each card carries its own renderer. */
    function useNearViewport(ref) {
      const [near, setNear] = useState(false)
      useEffect(() => {
        if (near || ref.current === null) return undefined
        if (typeof IntersectionObserver === 'undefined') {
          setNear(true)
          return undefined
        }
        const observer = new IntersectionObserver((entries) => {
          if (entries.some(entry => entry.isIntersecting)) setNear(true)
        }, { rootMargin: '600px 0px' })
        observer.observe(ref.current)
        return () => observer.disconnect()
      }, [near])
      return near
    }

    /** One card: the sandboxed iframe, its handshake, and what its buttons ask for. */
    function CardFrame({ program, title, streaming, inputActions }) {
      const box = useRef(null)
      const frame = useRef(null)
      const near = useNearViewport(box)
      const [ready, setReady] = useState(false)
      const [height, setHeight] = useState(0)
      const [trouble, setTrouble] = useState(null)
      const dark = useSyncExternalStore(subscribeTheme, isDark)

      useEffect(() => {
        if (!near) return undefined
        function listen(event) {
          const target = frame.current && frame.current.contentWindow
          const data = event.data
          if (!target || event.source !== target || !data || data.source !== 'daemon-openui') return
          if (data.type === 'boot') {
            loadAssets().then(
              ({ js, css }) => target.postMessage({ source: 'daemon-openui-host', type: 'boot', js, css }, '*'),
              error => setTrouble('The card renderer did not load: ' + (error && error.message ? error.message : String(error))),
            )
          } else if (data.type === 'ready') {
            setReady(true)
          } else if (data.type === 'height' && typeof data.height === 'number') {
            setHeight(Math.min(Math.max(0, data.height), MAX_HEIGHT))
          } else if (data.type === 'say' && typeof data.text === 'string' && data.text.trim() !== '') {
            if (inputActions && typeof inputActions.setDraft === 'function') {
              inputActions.setDraft(data.text)
              inputActions.submit()
            }
          } else if (data.type === 'open') {
            const url = webUrl(data.url)
            if (url !== null) window.open(url, '_blank', 'noopener,noreferrer')
          }
        }
        window.addEventListener('message', listen)
        return () => window.removeEventListener('message', listen)
      }, [near, inputActions])

      useEffect(() => {
        const target = frame.current && frame.current.contentWindow
        if (!ready || !target) return
        const font = getComputedStyle(document.body).fontFamily
        const canvas = box.current ? surfaceBehind(box.current) : ''
        target.postMessage({ source: 'daemon-openui-host', type: 'program', program, streaming, theme: dark ? 'dark' : 'light', font, canvas }, '*')
      }, [ready, program, streaming, dark])

      if (trouble !== null) return h('p', { className: 'dmo-note err' }, trouble)
      // The iframe stays visible at a working height while it draws: Chromium does not render a hidden
      // or empty cross-origin frame, so a hidden one would never report its height.
      const waiting = !ready || height < 8 || program.trim() === ''
      return h('div', { className: 'dmo-card', ref: box },
        near ? h('iframe', {
          ref: frame,
          className: 'dmo-frame',
          title,
          srcDoc: PAGE,
          sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox',
          allow: 'clipboard-write',
          // Same colour scheme as the page inside: when they differ, Chromium paints an opaque default
          // backdrop behind the frame (#121212 in dark), and the card stops looking like part of the chat.
          style: { height: (waiting ? WAIT_HEIGHT : height) + 'px', opacity: waiting ? 0 : 1, colorScheme: dark ? 'dark' : 'light' },
        }) : null,
        waiting ? h('div', { className: 'dmo-wait', role: 'status' }, h('span', { className: 'dmo-wait-dot' }), 'Drawing ' + title + '…') : null)
    }

    /** The show_ui tool row: the card as the model writes it. */
    function ShowUiView(props) {
      const block = props.block
      const args = block && block.args
      const program = (args && args.text('program')) || ''
      const title = (args && args.text('title')) || 'Interactive card'
      const settled = props.phase === 'result'
      if (settled && block.isError === true) return h('p', { className: 'dmo-note' }, 'The card "' + title + '" had problems; daemon is redrawing it.')
      const streaming = !settled && !(args && args.complete('program'))
      return h(CardFrame, { program, title, streaming, inputActions: props.inputActions })
    }

    /** Under a completed turn's reply: the cards its show_ui calls drew. */
    function TurnCards(props) {
      const cards = props.useCards(String(props.turn.turn))
      const shown = (cards || []).filter(card => card.ok === true && card.program.trim() !== '')
      if (shown.length === 0) return null
      return h('div', { className: 'dmo-cards' }, shown.map(card => h(CardFrame, {
        key: card.callId, program: card.program, title: card.title, streaming: false, inputActions: props.inputActions,
      })))
    }

    function parseArgs(text) {
      try {
        const value = JSON.parse(text)
        return value !== null && typeof value === 'object' ? value : {}
      } catch {
        return {}
      }
    }

    // One hidden chat node per show_ui call, settled by its result; the turn tail reads them per turn.
    const showUiCalls = new Set()
    const cardDefinition = {
      kind: NODE_KIND,
      target: 'chat',
      match: (event) => {
        if (event.type === 'tool/call' && event.data && event.data.name === 'show_ui') {
          const id = String(event.data.callId)
          showUiCalls.add(id)
          return { id, role: 'start' }
        }
        if (event.type === 'tool/result' && event.surfaceOp === 'append') {
          const id = String(event.data.message.source.callId)
          if (showUiCalls.has(id)) return { id, role: 'update' }
        }
        return null
      },
      start: (_context, match) => {
        const args = parseArgs(match.event.data.arguments)
        return {
          callId: String(match.event.data.callId),
          title: typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : 'Interactive card',
          program: typeof args.program === 'string' ? args.program : '',
          ok: null,
        }
      },
      update: (context, match) => match.event.type === 'tool/result'
        ? { ...context.state, ok: match.event.data.message.isError !== true }
        : context.state,
      buildViewNode: (context) => {
        const start = context.start
        if (start === undefined || context.state === undefined) return null
        return {
          key: context.key, kind: NODE_KIND, id: context.id, target: 'chat',
          anchorSeq: start.event.seq, location: start.location, visibility: 'hidden', data: context.state,
        }
      },
    }

    exports.inject = ['slots', 'sessions', 'uiConversation']
    exports.apply = function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.daemonOpenui = ''
        style.textContent = CSS
        document.head.append(style)
        return () => style.remove()
      }, 'daemon-openui: styles')
      ctx.effect(() => ctx.uiConversation.events.register(cardDefinition), 'daemon-openui: card nodes')
      ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'show_ui' }, ShowUiView))
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: '@daemon/openui',
        inject: (sessionId) => {
          const binding = ctx.sessions.binding(sessionId)
          if (binding === undefined) throw new Error('daemon-openui: unknown session "' + sessionId + '"')
          const chat = ctx.uiConversation.binding(binding).target('chat')
          return {
            keyedHooks: {
              cards: (turn) => {
                const snapshot = chat.getSnapshot()
                if (snapshot === undefined) throw new Error('daemon-openui: the chat target is unavailable')
                return snapshot.nodes.turnDataSource(Number(turn), NODE_KIND)
              },
            },
          }
        },
      }, TurnCards))
    }
    return module.exports
  },
})

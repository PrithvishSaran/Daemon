// Browser half of @daemon/presets, hand-written in dsh's client bundle format
// (window.__ModuleLoader__.load + an injected require), so it needs no build step.
// The `suggest_preset` card: why another preset fits, and a button that opens a new chat on it with
// the task in the composer (dsh fixes a chat's preset at its first turn); the owner sends it there.
// dsh folds a completed turn's steps away, so the card is drawn under the reply
// (`conversation.chat.turnTail`, from one hidden chat node per successful call) as well as in its row.
window.__ModuleLoader__.load({
  id: '@daemon/presets',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const { Button } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const { useState } = React

    const NODE_KIND = 'daemon-preset-suggestion'

    // Kept in step with src/catalog.ts by the package's test.
    const NAMES = { 'daemon': 'daemon', 'daemon-chat': 'Chat', 'daemon-code': 'Code', 'daemon-review': 'Review', 'daemon-research': 'Research', 'daemon-ops': 'Ops', 'daemon-batch': 'Batch', 'daemon-terminal': 'Terminal', 'daemon-builder': 'Builder' }

    const CSS = `
.dmps { display: flex; flex-direction: column; gap: 8px; margin: 4px 0 8px; padding: 12px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.dmps-head { margin: 0; font-weight: 600; }
.dmps-reason { margin: 0; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dmps-task { margin: 0; padding: 8px 10px; border-left: 2px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 120px; overflow: auto; }
.dmps-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dmps-note { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
`

    function SuggestionCard({ preset, reason, task, ready, openChat }) {
      const [state, setState] = useState('idle')
      const label = NAMES[preset] || preset
      const open = () => {
        try {
          openChat(preset, task)
          setState('opened')
        } catch (error) {
          setState('failed: ' + (error && error.message ? error.message : String(error)))
        }
      }
      return h('div', { className: 'dmps' },
        h('p', { className: 'dmps-head' }, 'Better in ' + label),
        reason ? h('p', { className: 'dmps-reason' }, reason) : null,
        task ? h('p', { className: 'dmps-task' }, task) : null,
        h('div', { className: 'dmps-acts' },
          h(Button, { variant: 'primary', size: 'sm', disabled: !ready, onClick: open }, 'Open in ' + label),
          state === 'opened' ? h('span', { className: 'dmps-note' }, 'Opened a new ' + label + ' chat with the task; send it there.') : null,
          state.startsWith('failed') ? h('span', { className: 'dmps-note' }, 'Could not open it (' + state.slice(8) + '). Pick ' + label + ' in a new chat.') : null))
    }

    function rowView(openChat) {
      return function SuggestPresetView(props) {
        const args = props.block && props.block.args
        const preset = (args && args.text('preset')) || ''
        const settled = props.phase === 'result'
        if ((settled && props.block.isError === true) || preset === '') return null
        return h(SuggestionCard, { preset, reason: (args && args.text('reason')) || '', task: (args && args.text('task')) || '', ready: settled, openChat })
      }
    }

    function tailView(openChat) {
      return function TurnSuggestions(props) {
        const shown = (props.useSuggestions(String(props.turn.turn)) || []).filter(s => s.ok === true && NAMES[s.preset] !== undefined)
        if (shown.length === 0) return null
        return h(React.Fragment, null, shown.map(s => h(SuggestionCard, { key: s.callId, preset: s.preset, reason: s.reason, task: s.task, ready: true, openChat })))
      }
    }

    function parseArgs(text) {
      try {
        const value = JSON.parse(text)
        return value !== null && typeof value === 'object' ? value : {}
      } catch {
        return {}
      }
    }

    const suggestCalls = new Set()
    const suggestionDefinition = {
      kind: NODE_KIND,
      target: 'chat',
      match: (event) => {
        if (event.type === 'tool/call' && event.data && event.data.name === 'suggest_preset') {
          const id = String(event.data.callId)
          suggestCalls.add(id)
          return { id, role: 'start' }
        }
        if (event.type === 'tool/result' && event.surfaceOp === 'append') {
          const id = String(event.data.message.source.callId)
          if (suggestCalls.has(id)) return { id, role: 'update' }
        }
        return null
      },
      start: (_context, match) => {
        const args = parseArgs(match.event.data.arguments)
        const text = value => (typeof value === 'string' ? value.trim() : '')
        return { callId: String(match.event.data.callId), preset: text(args.preset), reason: text(args.reason), task: text(args.task), ok: null }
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
        style.dataset.daemonPresets = ''
        style.textContent = CSS
        document.head.append(style)
        return () => style.remove()
      }, 'daemon-presets: styles')
      ctx.effect(() => ctx.uiConversation.events.register(suggestionDefinition), 'daemon-presets: suggestion nodes')
      // A new chat in the current workspace on that preset, with the task as its unsent draft.
      const openChat = (preset, task) => {
        const workspace = ctx.get('uiWorkspace')
        if (!workspace || typeof workspace.startSession !== 'function') throw new Error('no workspace navigation')
        workspace.startSession(undefined, { agentPreset: preset, prompt: task, whenDraftExists: 'replace' })
      }
      ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'suggest_preset' }, rowView(openChat)))
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: '@daemon/presets',
        inject: (sessionId) => {
          const binding = ctx.sessions.binding(sessionId)
          if (binding === undefined) throw new Error('daemon-presets: unknown session "' + sessionId + '"')
          const chat = ctx.uiConversation.binding(binding).target('chat')
          return {
            keyedHooks: {
              suggestions: (turn) => {
                const snapshot = chat.getSnapshot()
                if (snapshot === undefined) throw new Error('daemon-presets: the chat target is unavailable')
                return snapshot.nodes.turnDataSource(Number(turn), NODE_KIND)
              },
            },
          }
        },
      }, tailView(openChat)))
    }
    return module.exports
  },
})

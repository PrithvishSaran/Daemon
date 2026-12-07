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

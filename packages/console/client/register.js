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

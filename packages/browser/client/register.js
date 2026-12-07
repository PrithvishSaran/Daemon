// Mounts it all in the app: the CSS, the Browser page in the sidebar, and where dsh's right sidebar is
// present, the Browser tab of a chat's side panel (the in-app browser) and the watcher that opens it.
exports.inject = ['slots']
exports.apply = function apply(ctx) {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.daemonBrowser = ''
    style.textContent = STYLES.join('')
    document.head.append(style)
    return () => style.remove()
  }, 'daemon-browser: styles')
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'daemon-browser', order: 7, label: () => 'Browser',
  }, ({ size }) => h(IconGlobeOutlineRegular, { size })))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'daemon-browser' }, BrowserPage))

  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (panel) => {
    panel.effect(() => panel.sidebarRightTabs.register({
      id: PANEL_ID, kind: PANEL_KIND, priority: 'extension', title: () => 'Browser',
      guide: [{ id: 'open', order: 25, title: () => 'Browser', description: () => 'A real browser you and agents share', icon: IconGlobeOutlineRegular }],
    }), 'daemon-browser: panel tab type')
    panel.slots.inject('sidebar.right.pane.tab', () => panel.slots.register({ name: 'sidebar.right.pane.tab', key: PANEL_ID }, DeskPane))
    panel.effect(() => watchDesk(panel.sidebarRight), 'daemon-browser: open the panel when an agent browses')
  })
}

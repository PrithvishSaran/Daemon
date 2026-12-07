import type { DatabaseSync } from 'node:sqlite'

/**
 * A worker gets the baton and proxy URLs when its leg starts and keeps them for the whole leg, so a
 * restarted kernel listens where the last one did. A fixed port (install.yaml) always wins; a
 * remembered one that another process holds now gives way to a free one.
 */
export async function listenRemembered<T extends { url: string }>(db: DatabaseSync, key: 'baton_port' | 'proxy_port', fixed: number | undefined, listen: (port: number) => Promise<T>): Promise<T> {
  if (fixed !== undefined) return listen(fixed)
  const remembered = Number(db.prepare('SELECT value FROM kernel_state WHERE key = ?').get(key)?.value ?? 0)
  const started = remembered > 0 ? await listen(remembered).catch(() => listen(0)) : await listen(0)
  db.prepare('INSERT INTO kernel_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, new URL(started.url).port)
  return started
}

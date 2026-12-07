import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { openReadOnly } from '@daemon/core'
import { parse, stringify } from 'yaml'
import type { SetupContext } from '../context.ts'
import type { Prompter } from '../terminal.ts'

/**
 * Tells daemon who the owner is. The owner messages the bot; setup lists the accounts that wrote
 * directly to it or addressed it in the last 15 minutes (read-only from `os.db`) and adds the chosen
 * one to `owner.yaml`, which the kernel reads.
 */
export async function identifyOwner(ctx: SetupContext, ui: Prompter): Promise<void> {
  ui.say('Message daemon now: a direct message to the bot (Telegram, Discord, Slack), an email to its address, or an @mention on GitHub. Then come back.')
  await ui.ask('Press Enter once you have sent it... ')
  const recent = recentDirectSenders(ctx)
  if (recent.length === 0) {
    ui.say('No direct messages in the last 15 minutes. Is daemon running with the platform connected?')
    return
  }
  const accountId = await ui.choose('Which of these is you?', recent.map(r => ({ value: r.accountId, label: `${r.accountId}${r.displayName ? ` (${r.displayName})` : ''}` })))
  addOwnerAccount(ctx, accountId)
  ui.say(`${accountId} is now an owner account. daemon picks this up within a second.`)
}

export function recentDirectSenders(ctx: SetupContext, now = new Date()): Array<{ accountId: string, displayName: string | null }> {
  if (!existsSync(ctx.paths.dbPath)) return []
  const db = openReadOnly(ctx.paths.dbPath)
  try {
    const since = new Date(now.getTime() - 15 * 60_000).toISOString()
    return db.prepare(`
      SELECT a.account_id, a.display_name, MAX(e.received_at) AS last
      FROM envelopes e JOIN accounts a ON a.account_id = e.account_id JOIN threads t ON t.thread_id = e.thread_id
      WHERE (t.kind IN ('dm', 'email-thread') OR e.addressed = 1) AND a.is_bot = 0 AND e.received_at > ?
        AND a.account_id NOT LIKE '%:unverified:%'
      GROUP BY a.account_id ORDER BY last DESC
    `).all(since).map(row => ({ accountId: String(row.account_id), displayName: row.display_name === null ? null : String(row.display_name) }))
  } finally {
    db.close()
  }
}

export function addOwnerAccount(ctx: SetupContext, accountId: string): void {
  const file = ctx.paths.ownerFile
  const current = existsSync(file) ? parse(readFileSync(file, 'utf8')) as { name?: string, accounts?: string[] } | null : null
  const accounts = [...new Set([...(current?.accounts ?? []), accountId])]
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `# Owner accounts (platform:userId). The kernel reads this file; edit freely.\n${stringify({ name: current?.name ?? 'Owner', accounts })}`)
}

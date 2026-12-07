import type { InboundEvent } from '@daemon/contract'

/**
 * GitHub webhook deliveries → `InboundEvent`s. A new issue, a new pull request and a comment on
 * either are messages on the issue's Thread (`owner/repo` + number) from the GitHub account that
 * wrote them; an `@bot` mention addresses daemon. Markdown `>` quotes go to `quoted`. Other events
 * are not messages and are not stored. The delivery id is the dedupe key, so GitHub's redelivery of
 * the same delivery is one Envelope.
 */

interface GhUser { readonly login: string, readonly type?: string }
interface GhIssue { readonly number: number, readonly title: string, readonly body?: string | null, readonly user: GhUser }

export function toInboundEvent(event: string, delivery: string, payload: Record<string, unknown>, bot: { login: string }, answer: (repo: string, issue: number, firstLine: string) => string | null): InboundEvent | null {
  const repo = (payload.repository as { full_name?: string } | undefined)?.full_name
  if (!repo) return null
  let issue: GhIssue | undefined
  let author: GhUser | undefined
  let body = ''
  let id = ''
  if (event === 'issue_comment' && payload.action === 'created') {
    issue = payload.issue as GhIssue
    const comment = payload.comment as { id: number, body: string, user: GhUser }
    author = comment.user
    body = comment.body
    id = `comment-${comment.id}`
  } else if (event === 'issues' && payload.action === 'opened') {
    issue = payload.issue as GhIssue
    author = issue.user
    body = `${issue.title}\n\n${issue.body ?? ''}`
    id = `issue-${issue.number}`
  } else if (event === 'pull_request' && payload.action === 'opened') {
    issue = payload.pull_request as GhIssue
    author = issue.user
    body = `${issue.title}\n\n${issue.body ?? ''}`
    id = `pr-${issue.number}`
  } else {
    return null
  }
  if (!issue || !author || author.login.toLowerCase() === bot.login.toLowerCase()) return null
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const own = lines.filter(l => !l.startsWith('>')).join('\n').trim()
  const quoted = lines.filter(l => l.startsWith('>')).map(l => l.replace(/^>\s?/, '')).join('\n').trim()
  const mention = new RegExp(`(^|\\W)@${bot.login.replace(/[[\]]/g, '\\$&')}\\b`, 'i')
  const text = own.replace(mention, '$1').trim()
  const button = answer(repo, issue.number, text.split('\n')[0]?.trim().toLowerCase() ?? '')
  const command = button !== null ? { name: 'button', args: button } : /^\/([a-z][a-z0-9_]*)\s*(.*)$/s.exec(text)
  return {
    platform: 'github',
    platformEventId: delivery,
    account: { platformUserId: author.login, isBot: author.type === 'Bot' },
    conversation: { platformChatId: repo, kind: 'repo', platformThreadId: String(issue.number), title: issue.title.slice(0, 200) },
    addressedToAgent: mention.test(own) || button !== null,
    platformMessageId: id,
    text,
    quoted: quoted ? [{ text: quoted }] : [],
    ...command === null ? {} : Array.isArray(command) ? { command: { name: command[1]!, args: (command[2] ?? '').trim() } } : { command },
    raw: { event, delivery, repo, issue: issue.number },
  }
}

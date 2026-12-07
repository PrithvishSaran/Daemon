# @daemon/desk

## Summary

The Desk: daemon's conversation lane inside the dsh host. It claims explicit
Triggers from the kernel, asks the kernel which session each belongs to (one dsh session per
conversation **burst**: 30 idle minutes or 40 messages, Policy `gateway.desk`), creates or reopens
that session, and hands it the message. The Desk replies only through its `reply` tool, which sends
through the kernel's outbox with purpose, word cap and one-ack-per-request enforced there.

## Use this package

Mounted by `@daemon/bundle` (row `daemon-desk`, preset `daemon-desk`). Nothing to configure: the
model comes from Policy (`resolveRoute(policy, 'desk')`, Terra by default), the caps from
`gateway.wordCaps`.

| File | Owns |
|---|---|
| `src/plugin.ts` | dsh entry: connects to the kernel (retries until it is up), runs the Trigger feed, records failures as `desk.failed` in the ledger |
| `src/desk.ts` | One Trigger → its burst session: create/reopen, equip, follow up or steer; the delivered tail for a rotated Desk; `/new` |
| `src/reply-tool.ts` | `reply` (`answer`, `ack`, `question`, `result`) |
| `src/plugin.ts` (also) | Runs `@daemon/gateway`'s host commands before the Desk and registers its chat answerers |
| `src/propose-edit.ts`, `src/diff.ts` | `propose_edit` on the owner's Desk when Policy `gateway.edits.editableRepos` is set: str_replace → a `git apply`-ready patch → kernel RPC `edits.propose`; the kernel sends it as the request's one `result` with the `.patch` and Apply / Discard |
| `src/book.ts` | The Book view a fresh session starts with; `book_note`, `book_close` (kernel-scoped to the sender) |
| `src/ticket-tools.ts` | `ticket_create` (hands real work to a background worker and sends the ack with its done criteria), `ticket_status`, `ticket_message`, `ticket_stop` |
| `src/self-tools.ts` | Owner only: `daemon_status`, `config_change` and `platform_change` (each change goes to the owner as a card with Apply) |
| `src/service-tools.ts` | Owner only: `routine_propose`, `watch_propose`, `site_adopt` |
| `src/house-rules.ts` | The owner's chat house rules, frozen for the session and recorded as shown |
| `src/prompt.ts` | The Desk rules added to every Desk session |
| `src/render.ts` | What the model sees: quoted text fenced as data; owner messages as source `user` |
| `src/dsh-seams.ts` | The only place that types the dsh services the Desk uses |

## Model Experience

A Desk session has a persona, the time, the Desk rules and the tools `reply`, `book_note`,
`book_close` and the Ticket tools; the owner's Desk also gets the settings, platform, routine, watch,
site, house-rule and memory tools above. It has no shell, no files and no waiting: real work becomes a
Ticket. A fresh session's first message starts with the
sender's open Book entries (≤ 25 entries, ≤ 3,200 characters), fenced as data. Plain assistant text is never delivered, and the rules say so. Quoted, forwarded and
replied-to text arrives inside `[quoted …]` blocks marked as data. After a rotation the first
message carries the delivered tail (≤ 30 lines, ≤ 10,000 characters).

## Known limitations

- The owner's Desk gets memory (`@daemon/memory`): the card and pinned facts as runtime context, plus
  `memory_search`, `memory_remember` and, with background learning on, `memory_ask`.
- Memory is kept about the owner only, so a Desk talking to anyone else has no memory tools.

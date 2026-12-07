# @daemon/gateway

## Summary

The host's side of the gateway: the chat answerers for dsh's `approval/request` and
`user-questions/request` waterfalls, and the chat commands the host runs (`/new`, `/status`,
`/stop`). The kernel runs every command that changes kernel state (`/pair`, `/pause all`,
`/resume`, `/quiet`, `/sethome`, `/platform`; `kernel/src/gateway/commands.ts`), so those work while
the host is down, and owns each question's life: buttons, who may answer, expiry.

## Use this package

The Desk plugin (`@daemon/desk`) wires it: `HostCommands.handle(trigger)` runs before the Desk, and
both answerers are registered on the host context with `desk.currentFor(agentId)` telling them
which Trigger a Desk session is working on.

| File | Owns |
|---|---|
| `src/answerers.ts` | `approvalAnswerer` (Allow once / Deny; owner answers; timeout, kernel error or a wrong presser → `unavailable`), `questionAnswerer` (options as buttons, free-text reply, one question at a time; no answer → the asking tool fails) |
| `src/host-commands.ts` | `/new` (rotate the Desk), `/status` (one message: paused, Tickets, open questions, outgoing messages, budget), `/stop` |

Timeouts are Policy `gateway.answerers.approvalTimeoutSeconds` (300) and `questionTimeoutSeconds`
(900).

## Model Experience

None directly: a model sees only its tool's outcome (allowed, rejected, cancelled, unavailable) or
the answer batch, as dsh delivers them. The person sees one `question` item (≤ 80 words) with buttons.

## Known limitations

- Approvals are answered by the owner only.
- `/stop` only answers that nothing is running on that chat. A Ticket is stopped with `ticket_stop` on
  the Desk or from the app.
- No `/approve CODE` / `/deny CODE` text fallback: Telegram, Discord and the local adapter all have
  buttons.
- The Desk's own changes (settings, platforms, routines, watches) reach the owner as cards with an
  Apply button, not through these answerers.

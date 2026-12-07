# @daemon/router

## Summary

The Router: daemon's evaluation lane inside the dsh host. Messages not addressed to
daemon (group chats, listed bots, webhooks) that the gate marks `inferred` become Evals in the
kernel. This plugin claims them as candidate cards, built by code, and hands them in batches to one
long-lived dsh session (`router-1`, preset `daemon-router`). The session judges each card against
the owner's rules with `decide`; the kernel validates the judgement and applies the rule's accept
mode afterwards (`observe` → would-accept, `auto` → a Ticket with an `inferred` Mandate).

## Use this package

Mounted by `@daemon/bundle` (row `daemon-router`, preset `daemon-router`). Rules live in
`<OS_HOME>/policy/rules.yaml` (compiled into a Policy revision on save) and `/mode` changes a rule's
mode from chat. With no rule in `observe` or `auto`, nothing reaches the Router: the kernel closes
uncovered candidates itself. The model is `resolveRoute(policy, 'router')` (the default route unless
Policy `routes.roles.router` says otherwise); its use is metered as role `router`.

| File | Owns |
|---|---|
| `src/plugin.ts` | dsh entry: connects to the kernel (retries), ticks the Router every 3 s, records failures as `router.host-failed` |
| `src/router.ts` | One round: if the session is free, claim up to `router.batchMax` cards and follow them up into `router-1` (created or reopened once, equipped once) |
| `src/render.ts` | The card text: rules to judge, earlier decisions on the Thread, the message and its quotes fenced as data |
| `src/tools.ts` | `decide` (batch, per-item results), `ticket_lookup`, `stop_ticket` (rule Tickets only, enforced by the kernel) |
| `src/prompt.ts` | The Router rules added to its session |

## Model Experience

The Router session has a persona, the time, the Router rules and three tools: no shell, files,
memory or messaging. Each turn starts with a batch of candidate cards. It must judge every rule on a
card exactly once and, to accept, quote the message exactly for scope, intent and settledness; a
refused decision comes back with the reason, so it can fix and retry in the same turn.

## Known limitations

- One session for the whole installation, never rotated; dsh's compaction keeps it bounded.
- While the session works on a batch, new candidates wait; a card left undecided is offered again
  after `router.claimLeaseSeconds` (300 s), and closed as `failed` after `router.maxAttempts` (3).

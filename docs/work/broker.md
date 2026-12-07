# @daemon/broker

## Summary

The host model broker for the hands world. A hands-world child's
`openai-codex` route points at the broker on loopback with its leg's **placeholder** token. The
broker maps the placeholder to its leg, asks the kernel to admit the request against the
Ticket's budget (`budget.admit`), swaps in the real Codex grant, forwards the request and passes
the SSE stream back unchanged, then records the usage from the stream's terminal event
(`budget.record`). The real grant never leaves the dsh host.

## Use this package

The relay plugin owns one broker in the host: `start()` binds `127.0.0.1:<random>`,
`register(placeholder, { ticketId, role })` for each leg before its child starts, and
`unregister` when the leg ends. A child gets `urlFor(ticketId)` as `DAEMON_BROKER_URL`.

| File | Owns |
|---|---|
| `src/broker.ts` | The loopback server: placeholder check, admission, header swap, pass-through, usage scan |
| `src/grant.ts` | `codexGrant(ctx)`: the real token through the host's credential plane (pi-ai `getAuth`, which refreshes under the shared store's lock) |
| `src/jwt.ts` | The ChatGPT account id from a Codex token's auth claim |

| Status | Meaning |
|---|---|
| 401 | Unknown, ended or other-Ticket placeholder; nothing reaches upstream |
| 402 | Budget refused (not retryable, so the worker's step ends at once); the kernel parks the Ticket and alerts once |
| 503 | No Codex sign-in in the store |

## Model Experience

None directly. A worker sees a budget refusal as a failed model step whose error names the budget.

## Known limitations

- Admission estimates input as request bytes / 4 with nothing cached, and output as 4,000 tokens:
  conservative, so a Ticket can stop up to one step early (never late).
- SSE only. The hands profile forces `transport: sse`; WebSocket continuation is not proxied.
- The grant is read per request (pi-ai caches and refreshes it); a refresh failure answers 503.

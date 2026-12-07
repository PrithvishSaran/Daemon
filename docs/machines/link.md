# @daemon/link

## Summary

The wire between a brain and a site install. A site dials out to its brain over one
WebSocket; this package carries numbered byte streams over it, each with its own flow-control
credit, so a model stream, a baton call and the hands protocol share the connection without one
starving another.

## Who uses it

| Side | Package | Opens streams to |
|---|---|---|
| Brain | `kernel/src/link/` (the hub) | `hands` on the site |
| Site | `site-link/` | `broker`, `baton`, `proxy` on the brain |

No other target exists. Every endpoint a site can reach on the brain still demands a per-leg bearer.

## Files

| File | What |
|---|---|
| `src/mux.ts` | Frames, streams with credit, `splice` |
| `src/keys.ts` | The site's Ed25519 key, its fingerprint, the signed challenge |
| `src/protocol.ts` | `auth`, `hello`, `bye`, the version, the target lists |
| `src/backoff.ts` | Reconnect timing, the wake rule |

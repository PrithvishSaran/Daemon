# @daemon/step-guard

## Summary

The runaway-step guard. It watches every model reply as it streams (`agent/assistant-stream`) and stops a reply that:

- streams for more than **10 minutes**,
- grows past **150,000 characters** of text and tool-call arguments (reasoning is not counted), or
- **loops**, meaning the same 120-character block appears 8 or more times in the last 6,000 characters.

A stopped turn is cancelled with `{ kind: 'hook', reason: 'daemon step guard: …' }`, so the reason is recorded in the session. The agent then gets a follow-up turn saying what happened and how to continue: smaller steps, a short script that produces the data, and running it. After two follow-ups in an hour for the same agent, the third note asks it to report what blocks it instead of retrying.

It came from a chat that streamed one reply for more than 18 minutes (a workbook's data written inline). Nothing stopped it until the host restarted.

## Use this package

| Row | Where |
|---|---|
| `daemon-step-guard` (`@daemon/step-guard/plugin`) | daemon's bundle, top level: every agent of the app's host (chats, Desk, Router). It registers listeners only, no tools |
| The same row | `@daemon/hands-baton`'s patch: every worker |

Limits are row config: `maxMinutes`, `maxChars`, `repeats` and `followups`. Override them with a row of the same id in the profile patch.

| File | Owns |
|---|---|
| `src/watch.ts` | `StepWatch`: per-reply time, size and loop checks; pure, fed frames and a clock |
| `src/plugin.ts` | The listener, a 15-second clock check (it catches silent streams too), cancel, and the follow-up note |

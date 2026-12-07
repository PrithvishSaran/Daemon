# @daemon/hands-baton

## Summary

The baton tools a hands-world child sees. Each is a POST to the kernel's
loopback baton RPC with the leg's bearer, so a worker **proposes** and the kernel validates and
stores; nothing a worker sends becomes durable unless it matches `packages/contract/src/baton.ts`.
There is no tool, and no field, for `passes`; a signed contract cannot be changed.

| `DAEMON_BATON_ROLE` | Tools |
|---|---|
| `worker` (default; `quick`, `task`) | `baton_read`, `baton_progress_append`, `baton_handoff`, `baton_flush` |
| `campaign` | the four above plus `baton_contract_propose`, `baton_task_add`, `baton_task_evidence`, `baton_run` |
| `checker` | `checker_verdict` only (the kernel refuses any other call from a checker's bearer, and this one from a worker's) |

## Use this package

The installer adds it to the `daemon-hands` profile (`hands-daemon/src/profile.ts`). The hands
daemon gives each child `DAEMON_BATON_URL` and the leg's token in `DAEMON_HANDS_TOKEN`; without
both, the plugin registers nothing.

| File | Owns |
|---|---|
| `src/tools.ts` | The tool definitions per role and the HTTP call; usable directly in tests (`batonTools({ url, bearer }, role)`) |
| `src/keeper.ts` | The context keeper: on `compaction/start` it reports to the kernel (`/baton/compacted`, counted per leg) and injects a next-step message asking for `baton_flush`; at Policy `tickets.resetAfterCompactions` (2) the message also says to finish the task and hand off |
| `src/plugin.ts` | The dsh plugin row (injects `tools`, `agents`): registers the tools from the child's environment and, for workers, the keeper on `session/event` |
| `cordis.patch.yml` | Inserts the plugin row into the profile |

## Model Experience

Three tools. `baton_read` returns the Ticket's scope, done criteria (quoted or assumed), unseen
inbox notes with their ids, the last 20 progress entries and the previous handoff.
`baton_progress_append` takes one entry (≤ 4,000 characters). `baton_handoff` is the leg's last
action: `status` (`continue`, `done`, `blocked`), `summary`, `evidence`, `next`, `blocker`,
`humanAction` (one question for the person), `inboxSeen` (note ids read) and `unreadable` (sources
it could not read). A refused call returns the kernel's reason as a tool error.

Campaign tools take flat objects (no `oneOf`): `baton_contract_propose` takes `criteria[]` of `{ id,
text, kind: command|rubric, command?, expectExit?, expectOutput?, timeoutSeconds?, rubric?, covers? }`
and an optional `init`; `baton_task_add` `{ title, priority?, criteria? }` (ids `t1`, `t2`, …
assigned by the kernel); `baton_task_evidence` `{ taskId, evidence[] }`; `baton_run` `{ criterion }`
runs that command criterion of the **signed** contract in the worktree through the host (the hands
daemon's `exec`, exactly as the checker's code run, at most 240 s, 20 per leg) and returns `{ run:
{ exitCode, output, timedOut }, passes }`, for checks dsh's sandbox refuses. `checker_verdict` takes
`items[]` of `{ criterion, result, evidence, reproductionCommand?, reproductionObserved? }`.

## Known limitations

- The baton lives in kernel rows, not as files in the Ticket folder;
  the worker reads it through `baton_read` and the leg ritual.

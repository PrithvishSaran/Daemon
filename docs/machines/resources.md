# @daemon/resources

Tells every agent what the machine it runs on can take right now, and whether a planned job fits.

| File | Job |
|---|---|
| `src/read.ts` | Live reading: available RAM (cgroup limits included), CPU load, disk, GPU. |
| `src/judge.ts` | `judge(reading, plan)` answers `fits`, `tight` or `too-heavy`, with reasons and advice. |
| `src/render.ts` | The one-line summary agents see. |
| `src/agent.ts` | The `machine_resources` tool, plus a short context note on a turn's first step. |
| `src/plugin.ts` | The preset row that mounts them in dsh. |

The note is added on a session's first turn, when pressure changes, and otherwise at most every
30 minutes, so it does not disturb the prompt cache on every step.

Mount `@daemon/resources/plugin` in an agent preset. Workers get the same tool through
`@daemon/hands-baton`, so a reading always describes the machine the agent is really on.

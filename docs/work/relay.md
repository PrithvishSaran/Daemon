# @daemon/relay

## Summary

The relay in the dsh host: it runs `quick`, `task` and `campaign` Tickets as **legs in
the hands world**. For each queued Ticket it starts a leg in the kernel, mints the leg's bearer,
registers a placeholder token with the model broker, asks the hands daemon for an ACP child
(`dsh --profile daemon-hands`), and drives it over the daemon's stdio bridge with the leg ritual.
When the leg ends it tells the kernel *how* it ended (`legs.end`); the kernel decides what that
means from the worker's schema-checked handoff (result, question, park, failure).

## Use this package

The bundle mounts `@daemon/relay/plugin` in the host. It owns one `ModelBroker` (the only holder of
the real Codex grant) and one `Relay`. Policy `tickets.maxLegs` caps concurrent legs.

| File | Owns |
|---|---|
| `src/relay.ts` | The loop: ends orphaned legs after a host restart, serves workers' `baton_run` requests (`runs.claim` → `exec` → `runs.complete`, outside the slots) and field-note probes (`probes.claim` → `probe` → `probes.complete`), runs open checks, takes queued Tickets while the hands daemon is reachable, at most `maxLegs` at once |
| `src/acp.ts` | One hands-world ACP session: bearer → placeholder (`placeholderToken`) with the broker, child env (broker URL, baton URL and role, proxy with the bearer), attach, `newSession`, reasoning effort |
| `src/leg.ts` | One leg: rounds for `task` (no further round once the session compacted `resetAfterCompactions` times: the next leg starts clean), one turn per campaign leg, the campaign worktree (`prepareWorktree`: a git repo whose first commit holds whatever the folder had, e.g. an upgraded `task`'s files), stop/pause/wall-time watch, how it ended |
| `src/observe.ts` | After each leg, its dsh session log read by code: clean shell lines, limit classes and missing tool names, reported with `sites.observe`; the error text never leaves it |
| `src/ritual.ts` | The leg's start prompt with unseen inbox notes and their ids; `campaignPrompt` for planner and build legs |
| `src/check.ts` | `runRequested` (one `baton_run`) and one checker run: code runs of command criteria through the hands daemon's `exec`, a checker session (`check-<n>`, role `checker`, the checker's effort), code re-runs of reproductions, `checks.complete` |
| `src/checker-prompt.ts` | The checker's narrow, skeptical prompt (sign-off or verdict) |
| `src/watchdog.ts` | The watchdog: `Activity` (last ACP update since the prompt, tool calls in flight) and `isStalled` (silence past `stallSeconds` with no tool in flight and no model stream open at the broker). A stalled leg's turn is cancelled, gets 10 s to quiesce, and ends `stalled` (a crash for the restart count; the next leg gets the restart note) |
| `src/plugin.ts` | The host plugin: kernel connection, broker with `codexGrant(ctx)`, relay |

How a leg ends (what the relay reports): `idle` (the turn finished; the kernel reads the handoff),
`crashed` (the child died or a step failed for no budget or stop reason; no handoff counts too),
`budget` (the broker refused a step), `timeout` (the Ticket's wall minutes ran out), `stopped`
(the Ticket was stopped or the kill switch is on).

## Model Experience

The worker sees one start prompt per leg: the Ticket's title and class, its scope as its whole
authority, the done criteria (quoted or "(assumed)"), unseen notes as `[noteId] from <class>:
<note>…</note>` data, a restart note after a crash, the brief (`brief.for`: the site sheet
measured by code, `<site … trust="measured">`;), and the four steps (orient with `baton_read`,
work, prove, `baton_handoff`). A `task` gets "Continue with the next step…" for each further round
while its handoff says `continue`, up to its round cap. Permission requests are always cancelled:
effects are approved in the host, never by a worker.

## Known limitations

- The checker session has the worker's coding tools (same hands profile) and is told not to change
  anything; code re-runs happen after it, but nothing stops it from editing the worktree. Its
  independence comes from the narrow view, code-first verdicts and reproductions.
- A host restart ends running legs (their children die with the bridge): they end `interrupted`
  and the next leg starts from the baton and the git worktree. A live leg is not re-attached.
- `task` → `campaign` upgrade is the kernel's (`LegOutcomes.upgrades`, Policy `tickets.upgradeTasks`):
  a `task` still saying `continue` at its round cap, or after `resetAfterCompactions` compactions in
  one leg, becomes a campaign; its next leg is the planner over the same baton and work folder.
- A `blocked` leg goes through the kernel's human gate (`kernel/src/tickets/human-gate.ts`):
  standing order, `os-reviewer` (code), then a Ticket Question; the answer is a note and resumes it.
- A `quick`/`task` worktree is an empty folder; a campaign's is a fresh git repository. Cloning the
  owner's repo into it is not done yet.
- Tests run a stand-in ACP agent (`test/fixtures/stand-in-agent.mjs`) through the real hands
  daemon, broker and kernel; the real `dsh` child is exercised in the live exit run.

# 05 · Relay runtime

The engine that carries Tickets to completion over minutes, hours or weeks. It applies the Relay
architecture (`../prior/03-relay-long-running-autonomous-agents-spec.md`) on top of dsh's Goal,
subagent, Schedule, compaction and session primitives. Its core rule: **no model holds a task for
days; the harness does.**

Requirements covered: R-L1 to R-L6.

## 1. Ticket classes

| Class | Shape | dsh primitive it reuses | Typical length |
|---|---|---|---|
| `quick` | One worker turn in a fresh hands-world session, result back | ACP child of the `daemon-hands` profile, one prompt | seconds to minutes |
| `task` | One worker session the relay re-prompts while its handoff says `continue`, up to the round cap (`tickets.taskMaxRounds`) | ACP child, host-driven rounds (V19: a dsh Goal's activation is process-local and needs human re-arming after a restart, and lives inside the child where the host cannot count rounds) | minutes to an hour |
| `campaign` | A relay of fresh legs sharing a baton | daemon leg runner (this doc), the host-driven sibling of dsh's `tool-ralph` | hours to weeks |

Why not simply use dsh's Ralph tool for campaigns? `tool-ralph` is a *foreground model-facing
tool*: a parent session calls it and waits, and it "requires explicit human intent"
(`packages/experimental/tool-ralph/README.md`). Its round reports "are not independently
verified". A campaign must run without any session waiting on it, survive host restarts and pass
a separate checker. The leg runner keeps Ralph's good parts (fresh child per round, a bounded
structured handoff, the shared workspace as authority) and moves the loop into a host service.

**Upgrades.** A `task` that hands off `continue` at its round cap, or after
`tickets.resetAfterCompactions` (2) compactions in one leg, becomes a `campaign` (kernel
`LegOutcomes.upgrades`; Policy `tickets.upgradeTasks`, default on; off restores the park at the round
cap). The Ticket keeps its Mandate, criteria, budget and baton: the planner leg reads the task's
progress log and last handoff, and the worktree's first commit holds whatever the task left in the
folder. The round cap becomes the leg cap (`campaignMaxLegs`); a `notice` event and a
`ticket.upgraded` ledger entry record it. Upgrades cost no attention (no question, no alert) because
the budget does not grow.

## 2. The baton

Everything the next leg needs. **The baton is kernel records; the worktree holds the work (V23).**
The baton lives in `os.db` tables written only by the kernel (D-31), so its guards are SQL
constraints a worker cannot reach even before the worker principal exists, and there is nothing to
keep in sync between files and `os.db`. The work is a git worktree in the Ticket folder
(`C:\ProgramData\dsh-hands\tickets\<ticketId>\work`, protected DACL: `dsh-hands` Modify on the
worktree only, the owner read; `~/.daemon/hands/tickets/<id>/work` until the Q16 install, V17). The
host prepares it: `git clone --no-hardlinks` from the owner's repo, or a fresh repo whose first
commit holds whatever the folder had (empty, or an upgraded `task`'s files).

*As built (V41, 2026-11-09):* the owner names the repo through `ticket_create`'s `folder` (owner-only,
inside a Policy `tickets.attachRoots` root, default none; never overlapping daemon's own homes). A git
folder is cloned `--no-hardlinks` with its remote removed; a plain folder is copied without links (up
to `tickets.attachMaxMb`) and committed as the base. After every leg the host commits what the worker
left and hands the result back: `git fetch` into the owner's repo as branch `daemon/<id>` (their
checkout untouched), or a patch `sessions/<name>.patch`; the result message names it. Every work
folder also has a readable junction `hands/sessions/<date>-<title>-<id>`.

*As built (V42, 2026-11-09):* an attached folder is used one of two ways, the owner's choice per
Ticket: **directly** (`tickets/<id>/work` is a junction to the folder, changes land in place,
nothing is copied or delivered; a campaign needs the folder to be a git repository) or **on a copy**
(as above; kept for a daemon that runs elsewhere than the folder). Unless the request said which,
the Ticket waits and the owner gets one question with two buttons.

**Every baton record is written by the kernel (D-29).** Workers *propose* changes through
schema-checked baton RPC tools (`baton_progress_append`, `baton_task_add`, `baton_task_evidence`,
`baton_contract_propose`, `baton_handoff`, `baton_flush`, `baton_run`, plus `baton_read`), each a
POST to the kernel's loopback baton RPC with a per-leg bearer that reaches only that Ticket's baton
and carries a role (`worker` or `checker`). The kernel validates schema and size before storing. No
worker tool or field can set `passes`, and a table trigger refuses `passes = 1` without
`checked_by = 'check:<id>'`.

| Record (table) | Proposed by → stored by the kernel | Rules |
|---|---|---|
| Scope and criteria (`tickets`, `mandates`, `ticket_criteria`) | Desk/Router at creation; requester-approved edits only | Goal, scope (copied from the Mandate), constraints, links. Rarely changes. |
| Contract (`baton_contracts`) | Planner leg (leg 0) via `baton_contract_propose` + checker sign-off | The done criteria, agreed **before** building: each criterion has an id, a check (command, UI script, or rubric), a threshold, and the requester's quote where one exists (doc 04 §5). Frozen (a trigger refuses UPDATE and DELETE once signed) and hashed at checker sign-off; until then a re-proposal replaces the unsigned revision; a later change needs a new `contractRev`. Optional `init` command run by each leg first. |
| Task ledger (`baton_tasks`) | Planner leg creates; workers add via `baton_task_add`; **only the checker path sets `passes`** | Ordered task ledger: `{ id, title, priority, passes: false, evidence?, checkedBy?, checkedAt? }`. |
| Progress log (`baton_progress`) | Each leg, via `baton_progress_append` | Append-only log: what was done, what was learned, what to do next. |
| Handoff (`baton_handoffs`) | Each leg, last action, via `baton_handoff` | `{ leg, status: 'continue'\|'done'\|'blocked', summary, evidence[], next[], blocker?, humanAction?, approval?, inboxSeen[], unreadable[] }`. Shape follows dsh's Ralph handoff (status, summary, evidence, next steps, blocker), `docs/glossary.md` §Ralph. `inboxSeen` acknowledges inbox notes (doc 04 §5). |
| `notes/` | Workers, inside the worktree | Offloaded large outputs, research, decisions. Referenced by path, never pasted into context. |
| Memory flush (`baton_flushes`), compactions (`baton_compactions`) | Context keeper before compaction (`baton_flush`; the keeper counts compactions per leg) | Durable facts the leg would otherwise lose (memory tier T1, doc 06 §2). |
| git history | Each leg commits at least once | Checkpoints. A leg with no commit and no handoff is treated as crashed. |

## 3. Leg runner

A host service (`@daemon/relay`, `ctx.relay`) that owns the campaign loop. Each leg runs in the
**hands world** (doc 02 §4, D-28): the relay asks the hands daemon, over its named pipe, to spawn
`dsh --profile daemon-hands acp` as `dsh-hands`, and drives it through dsh's ACP provider. The
child holds a per-Ticket placeholder credential (the host model broker attaches the real grant),
reaches the network only through the kernel's egress proxy, runs dsh's ACL sandbox
(`workspace-write` on the worktree), and runs in a Job object with a memory cap and
`KILL_ON_JOB_CLOSE`. Its approval policy is `never` (fail closed): approvals happen at the effect
level in the host (§7).

```text
for each runnable campaign (respecting concurrency caps and budgets):
  leg = nextLegNumber(ticket)
  session = handsDaemon.spawnAcp({ sessionId: `leg-${ticketId}-${leg}`, profile: 'daemon-hands',
                                   cwd: worktree, agentOptions: workerRoute, bearer: ticketBearer })
  session.followup(ritualPrompt(ticket, leg, unseenInboxNotes))   // source.kind: 'relay'
  await idle(session) or watchdog verdict or budget stop
  report = the leg's handoff as stored by the kernel (+ git log since last checkpoint)
  store LegReport in os.db (durable before acting on it)
  switch report.status:
    'continue' → schedule next leg (immediately, or after `cooldown`)
    'done'     → run checker (§6); pass → Ticket ready; fail → append findings to tasks, continue
    'blocked'  → human gate (§7): park the Ticket, forward humanAction, take other ready work
  no report    → crashed leg: restart policy (§5)
```

Concurrency: at most `maxLegs` worker sessions at once (default 2), plus `reservedSlots` (default 1)
kept free for a person's explicit `quick`/`task` request so new work never makes a person wait
(superagent `src/executor/dsh.ts:166–195` there). Open checks run before new legs and share the
non-reserved slots. Workers' `baton_run` requests are served every relay tick, outside the slots.
A campaign waits `cooldownSeconds` after its last leg.

## 4. The leg ritual

The fixed start prompt for every leg, from Anthropic's autonomous-coding quickstart
(`prompts/coding_prompt.md`, read at `anthropics/claude-quickstarts@8ef47d7`):

1. **Orient.** `git log --oneline -20`, `git status`; the scope, contract, task ledger, progress
   tail, memory flush and previous handoff are rendered into the ritual (or read through
   `baton_read`), with any unseen inbox notes.
2. **Boot.** Run the contract's `init` command if present.
3. **Re-test.** Re-run one or two tasks already marked passing. Anything broken is fixed first.
4. **Pick one.** The first task with no recorded evidence; evidenced tasks are listed as done by
   earlier legs (V27: `passes` is set only by the checker's final verdict, so "the first task not
   passing" named t1 for every leg in E12). One task per leg.
5. **Build.** Delegate exploration to dsh subagents; keep their returns short (1,000–2,000 tokens);
   write big output to `notes/`.
6. **Prove.** Run the task's check exactly as the contract states (tests, UI script through dsh
   browser use, or rubric). Record evidence with `baton_task_evidence`. Do not set `passes`. dsh's
   worker sandbox refuses some child processes (`node --test` → `spawn EPERM`, G7); for those the
   worker calls `baton_run { criterion }`, which runs that command criterion of the **signed**
   contract through the hands daemon's `exec` in the worktree, exactly as the checker's code run
   (at most 240 s, 20 per leg), and returns the exit code, output tail and whether it meets the
   threshold. The worker cannot choose the command.
7. **Hand off.** Commit; `baton_progress_append`; `baton_handoff` (acknowledging inbox notes seen);
   leave a clean tree; stop.

Inside the window, keep this order (Relay spec §"One leg"): stable prefix (system prompt, tools,
short AGENTS.md), the one task, terse work output, helper summaries, and the plan recited last.

*Proposed (doc 16 §3):* **step 0, the brief.** As built, the start prompt
(`packages/relay/src/ritual.ts`) tells a leg its scope, criteria and notes and nothing about where
it is working, so every fresh leg finds out again which shell and tools the machine has, how the
repository is built and tested, and what the sandbox refuses. The brief puts that in front of the
ritual: the site sheet (facts measured by code) and the house rules in scope, at most
`brief.maxTokens` (900), rendered once per leg and recorded in `leg_briefs`.

## 5. Watchdog

| Signal | Source | Meaning |
|---|---|---|
| Primary heartbeat | Time since the leg session's last durable `session/event` | Something is happening |
| Second signal | A tool call in flight (`tools/execute` started, not ended), a dsh job emitting output (`ctx.jobs`), or the model stream open | It is busy, not dead |
| Process signal | Host alive (supervisor `/health`); hands daemon reports the leg process alive | The host is fine, or the leg is alive while the host restarts |

Escalation ladder, cheapest first (Gas Town's dumb timer → triage → patrol, Relay spec §Watchdog):

1. **Timer.** No primary heartbeat (the last ACP `session/update` since the prompt) for
   `tickets.stallSeconds` (default 600) *and* no second signal (a tool call in flight, or a model
   stream open at the broker) → stall.
2. **Triage.** Cancel the leg's turn (ACP `cancel`), give it 10 s to quiesce, and end the leg
   `stalled` (a crash for the restart count).
   If a commit or partial handoff exists, start the next leg from it; otherwise restart this leg
   number with the restart note: *"The previous attempt was interrupted. Check current state
   (git status, baton_read, notes/) before repeating any outside action."* (superagent
   `src/core/assignments.ts:21` there).
3. **Halt.** After `maxRestarts` (default 3) consecutive crashed legs, park the Ticket and send one
   `alert` with the last error. Never loop forever.

**Planned fresh starts.** Even healthy legs end at their wall time (`legMinutes`, 45) or when
context compacts twice; the next leg starts clean. A host restart under a leg ends it `interrupted`,
which neither counts as a crash nor breaks a run of crashes (V24). Long-lived sessions drift (Cursor's finding in the Relay spec).

**False alarms.** A leg running a long test suite has a tool in flight, so the second signal
suppresses the stall (Relay failure "False stuck alarms").

## 6. Checker

A separate hands-world session per check (V25): an ACP child of the same `daemon-hands` profile
with baton role `checker` (its bearer reaches only `checker_verdict`; a worker's bearer never does),
at `tickets.checker.effort` set through ACP. There are two kinds: the **sign-off** after the planner
leg reviews the contract (nothing is built yet, and that is expected) and signs exactly the revision
it reviewed; the **verdict** after a leg says `done` judges the work.

| Rule | How |
|---|---|
| Separate and skeptical | Own session and persona; prompt states its job is to find reasons the work does *not* meet the contract |
| Same model, different everything else | The owner chose the **same Codex route** for the checker (Q2). The Relay spec warns that a same-model supervisor shares the worker's blind spots (Project Vend 2), so independence comes from the rows below instead. `checkerRoute` stays a Policy setting so a second provider can be switched on later without code |
| Fresh, narrow context | The checker never sees worker transcripts or the progress log. It gets only the scope, the requester's criteria, the contract, the task titles with the workers' claimed evidence, the change list, and the raw output of the contract's command checks run by code. Its own shell has the worker sandbox, so a refused re-run there (spawn EPERM) is never a failure: it judges command criteria from the code runs (G7) |
| Higher effort | Reasoning effort `high` for the checker against `medium` for workers (Policy) |
| Code decides first | Executable criteria (tests, exit codes, schema checks, UI scripts) are judged by code against their thresholds *before* the model sees them. The model judges only rubric criteria, and cannot override a failed executable one |
| Evidence for every pass | A `pass` needs a reproduction (command plus observed output) that code re-runs; a pass that does not reproduce is a fail |
| Spot audits | One in ten passed campaigns (Policy) gets a `digest`-severity line asking the owner to glance at the result. It costs no interrupt and is the only human check on shared blind spots |
| Hard thresholds | Each contract criterion has a numeric or boolean threshold; the checker cannot pass a criterion whose check failed, enforced by code comparing its verdict with the recorded check output |
| Test like a user | UI criteria are verified through dsh browser use, not by reading code |
| Cannot be edited by workers | The contract and task ledger are kernel rows; the signed contract is frozen and hashed by trigger; `passes` is set only through `checks.complete` with a `check:<id>` (a table trigger refuses anything else) |
| Re-runs in the hands world | Command criteria and the checker's reproductions run through the hands daemon's `exec` (Windows PowerShell 5.1 by full path, scrubbed environment, in the worktree, tree-killed on timeout), outside any dsh session and never in the host |
| Verdict schema | `{ criterion, result: 'pass'\|'fail', evidence, reproduction }[]`, stored as a CheckReport |

A failed check appends the findings as new tasks and an inbox note and continues the campaign. Two
failed checks on the same criterion at the same head commit park the Ticket (`check-loop`); three
checker errors in a row park it (`checker-failed`). A passed verdict sets `passes` on every task at
once and sends the result; every `spotAuditEvery`-th pass (10) adds the digest spot-audit line.

For `quick` and `task` Tickets the checker is optional and set by the Ticket's contract; any Ticket
with outside side effects (sends, merges, deploys) requires it.

## 7. Human gate

When work needs a person, the relay spends attention in this order:

1. **Standing orders.** If the Ticket's routine or rule pre-authorises the action (scope, target,
   limit), proceed. Standing orders are owner-authored files (§8).
2. **Reviewer.** A blocked handoff may name one `approval: { action, target }`. The standing order
   is the routine's `approve` list. `os-reviewer` is code, not a model: it approves only a `fetch`
   whose host the Mandate's `egressAllow` covers, the one grant code can check (V26: workers have
   no outside effects of their own yet, and text scope cannot be judged by code). dsh's experimental Auto review
   (`packages/experimental/auto-review`) is an alternative reviewer for tool-level risk; it treats
   only `source.kind: 'user'` text as instruction, so daemon must pass the owner's words through
   correctly (see `11-dsh-integration-map.md` §5, item 3).
3. **Person, by severity.** One concrete question through the leg report's `humanAction`, forwarded
   unchanged as a Ticket Question (stage `waiting-person`, expires after `questionHours`); the
   answer becomes an inbox note and resumes the Ticket.
4. **Park and take ready work.** The Ticket's stage becomes `waiting-person`; the relay runs other
   campaigns. The answer resumes the Ticket with a new leg.

**Approvals are at the effect level, in the host.** Workers have no outside effects of their own:
pushes, PR comments, sends and merges are host effect tools, checked against the Mandate in code and
routed to `os-chat-approval`. Workers hold no credentials at all; a push the Mandate allows is
performed by the host from the worktree.

## 8. Clock and routines

| Clock source | Mechanism |
|---|---|
| Campaign legs | Leg runner's own loop and cooldowns |
| Routines (standing orders) | The **kernel clock** (D-31), with the same timing kinds dsh Schedule uses (`cron`, `rrule`, `daily`, `weekly`, `every`, `at`, `after`). It creates the routine's Ticket directly instead of sending a Schedule message into a session, so routine Triggers pass Intake and the gate (row 12). A dsh Schedule message would go straight into a session inbox and skip both (`schedule/README.md:229`). It also removes Schedule's crash window (doc 11 §5) |
| Digests | A kernel-clock `daily` entry per Person that drains `digest` Outbox items |
| Heartbeat check-ins | Optional `every` kernel-clock entry running a short checklist routine; replies only when something needs attention |
| Events | Gateway Triggers (doc 03) |
| Watches *(proposed, doc 17 §3)* | Owner files in `<OS_HOME>/watches/`, compiled like routines. Each occurrence runs one probe by code and no model. Only a change of state (`ok → failing`, `failing → ok`) reaches a person, and a watch may name a routine to run as a Ticket when it fires |
| Backup *(proposed, doc 17 §7)* | A daily kernel job, no model |

*As built:* the timing kinds are `cron`, `daily`, `weekly`, `every` (5 minutes or more) and `at`;
`rrule` and `after` are not supported (`kernel/src/routines/timing.ts`). *Proposed:* one more kind,
`on-watch`, for a routine that never fires on the clock and runs only when a watch names it (doc 17
§3.5).

A **routine** is a file in `<OS_HOME>/routines/<id>.md` with front matter:

```yaml
---
id: morning-brief
timing: { kind: cron, cron: { expression: "30 7 * * 1-5", time_zone: "Europe/London" } }
deliverTo: { person: owner, severity: next }
scope: Read my calendar, open PRs and yesterday's tickets; write a 150-word brief.
allowed: [web-search, github-read, calendar-read]
approve: [fetch]            # standing order: actions this routine may approve itself
budget: { weeklyPct: 0.8, minutes: 10 }   # weekly-% of the allowance (§10)
escalation: { onFailure: digest, onUnreadableSource: name-it }
---
Instructions for the run…
```

The routine compiler turns each file into a kernel-clock entry that creates a `quick` or `task`
Ticket with a `standing-order` Mandate (Policy revision + routine revision). Occurrences missed while
the laptop sleeps are recorded (`routine_occurrences`, `missed`): the newest runs once, and the
missed ones are named together in **one catch-up line per routine per wake** (five listed, then "and
N more"), never silence and never a duplicate run (V20: an `every: 5` routine after a night asleep
would otherwise send about 100 lines). Occurrences that fall due while the kill switch is on are
missed, not run after resume, and their line is held with the outbox. Rules from the
Managed Agents daily-brief quickstart: read bounded state, verify, record, **name unreadable
sources** instead of treating them as a quiet day, and enforce a spend cap (Relay spec, "Scheduled
run").

## 9. Crews (later)

v1 runs one leg per campaign. When parallelism is needed, the planned path is dsh's own
`dsh-agent-team` (a durable shared task board with compare-and-set ownership on a subagent tree,
`packages/team/agent-team/README.md`), with one role owning merges and the oracle pattern from the
C-compiler run so parallel agents chase different failures. Lock files are avoided (Cursor's lock
hoarding).

## 10. Budgets

**The unit is weekly-% of the subscription allowance (D-32).** Token and dollar budgets meant
different things per model: on the owner's logs a token on Astra costs about 5× the quota of one on
Sol. Each request's usage is converted with the provider's published credit table:

```text
credits   = uncached × rate_uncached(model) + cached × rate_cached(model) + output × rate_output(model)
primary-% = credits × s                       (s learned online from the owner's logs)
weekly-%  = primary-% × 0.156                 (weekly / 5-hour ratio, 0.154–0.161 every month)
```

| Model (published, credits per M tokens) | Uncached | Cached | Output |
|---|---|---|---|
| Astra | 250 | 25 | 1,250 |
| 6.1 Sol | 50 | 2.5 | 250 |
| 6.1 Terra | 25 | 1.25 | 125 |

- **`s` (primary-% per credit)** is learned from solo intervals in the Codex logs (`used_percent`
  on the 5-hour and weekly windows). **Admission uses the conservative `s`**: the maximum daily scale
  over the trailing 14 days. A model whose own scale drifts more than ±30% from the pooled scale over
  ≥ 8 days gets its own `s`.
- **A new model** is priced at its published rate × the current `s` from day one.
- **Health** is reported as WAPE, signed error and the share of days under-predicted, never as total
  error (which hides cancelling errors). If WAPE exceeds 25%, signed error leaves ±20%, or more than
  one day in three is under-predicted, admission falls back to halt-on-first-limit-error with a flat
  margin (fails closed).
- **Evidence is thin.** On 11 prequential days (each predicted only from earlier days) credits ×
  pooled scale scored WAPE 8% against 29% for a per-model token price; the advantage came from two
  model-launch days, and in steady state a recent per-model price did as well. The 5-hour window is
  not yet part of the admission unit.

| Budget | Scope | Default | Enforcement |
|---|---|---|---|
| Quota (weekly-%) | Per Ticket, per day (global), per role and tier | None unless set (owner, Q7): every cap is an optional Policy setting, `null` = no cap | `agent/pre-step` listener rejects the step when the next request's estimated weekly-% would exceed the remaining budget |
| Wall time | Per Ticket, per leg | Leg 45 min; campaign from Ticket | Watchdog cancels |
| Legs | Per campaign | 50 | Leg runner stops and parks |
| Attention | Per Person per day | doc 04 §7 | Outbox downgrades to digest |

A cap is a within-one-step bound, not a hard ceiling (G4): admission estimates the next request
before it is sent, and a provider cache miss can make that request about 10× the estimate (E9:
0.0131 against about 0.0015), so a Ticket stops **within one model step** of its cap. A hard
ceiling would need every estimate to assume no caching, which would stop a small cap after one or
two steps.

Hitting a budget **pauses and says so**: the Ticket parks with stage `parked`, reason
`budget-<kind>`, and one `alert` (or digest line for routines). A budget pause must never look like
silence (Relay failure "Silent failure").

Usage comes from each `assistant/message` settlement (dsh logs provider usage there; the earlier
session-log reading confirmed `cacheReadTokens` is present) and `ctx.tokenMeter` estimates for the
next request. The model broker tags every hands-world request with its Ticket and tier, so worker
usage is attributed even though the worker holds no credential.

## 11. Context keeper

| Rule | Setting |
|---|---|
| Compact near the limit | `dsh-compaction-basic` per-route policy: `thresholdRatio` 0.8 (default) or 0.85 for long-window routes; `retainRatio` 0.16 default (`packages/compaction/compaction-basic/README.md`) |
| Flush memory first | A `compaction/start` observer (`@daemon/hands-baton` keeper) reports the compaction to the kernel and asks the leg (via `agent.inject`) to call `baton_flush` on its next step; the latest flush reaches the next leg's ritual. This stays in the baton (T1); people memory is captured from Desk sessions only (doc 06 §5) |
| Offload, don't paste | Big tool output → `notes/` files; dsh `dsh-compaction-tool-result-pruner` trims oversized results |
| Stable prefix | Presets keep the system prompt and tool list fixed during a leg; skills change only between sessions (prompt cache safety) |
| Recite the plan | The ritual ends each worker step with the current task id and next action in the leg's own words |
| Planned resets | Two compactions (`resetAfterCompactions`) → finish the current task, hand off, new leg; a `task` that reaches it is upgraded to a campaign (§1) |

## 12. Failure modes and where each is handled

| Relay failure mode | daemon handling |
|---|---|
| Context rot, self-conditioning, goal drift | Fresh legs, compaction, recitation, small windows (§4, §11) |
| Running out mid-task | One task per leg; commit and log early |
| Context anxiety | Structured handoffs; compaction only |
| Time blindness | Contract checks name a fast subset for re-tests; the full suite runs at checker time |
| Premature victory | Only the checker sets `passes`; campaign ends only when every task passes |
| Marked passing too early | `passes` write is checker-only, enforced by a table trigger (no tool or field offers it) |
| Lenient checker | Separate, skeptical, fresh context, code judges executable criteria first, verdict vs recorded check output |
| Lock hoarding, herding | No locks in v1; crews later via task board and oracle |
| Coherence collapse | External ledgers and checks; restart from state |
| Shared blind spots | Same route by owner choice: mitigated by fresh narrow context, code-first verdicts, reproducible passes and 1-in-10 owner spot audits; `checkerRoute` can move to a second provider later |
| Self-harm | Supervisor, kernel and clock outside the agent's reach; workers run as a separate principal (doc 02 §4, doc 10) |
| False stuck alarms | Second signal (§5) |
| Silent failure | Budget pauses and unreadable sources are named |
| Poisoned memory | Origin labels; only owner-explicit facts are stored as preferences (doc 06) |
| Memory that hurts | Memory-on/off A/B in the drift monitor (doc 07) |
| Fresh legs forget the machine (found in the build: E12 legs 18–19 met `spawn EPERM` one after the other) | *Proposed:* field notes and the brief (doc 16 §3–§4) |
| The same question asked every time | *Proposed:* standing answers (doc 16 §6) |

## 13. Tests that define "done" for the relay

1. `kill -9` the host during leg 3 of a 6-task campaign while messages arrive; no Trigger is lost,
   every explicit message gets the kernel's ack within 10 s, the outbox keeps its order, the leg is
   ended as `interrupted` (not a crash) and the campaign resumes from the baton (V24), and it
   completes with every task passing and no task re-implemented from scratch.
2. A leg's attempts to write the baton outside its RPC, the signed contract, `os.db`, the runtime, the source or the
   owner's checkout all fail; a malformed baton RPC is rejected and not stored; no worker tool can set
   `passes`.
3. A leg that sleeps silently for 15 min without a tool in flight is stalled, cancelled and
   restarted; a leg running a 15-min test command is not.
4. A campaign whose budget is 1 weekly-% stops within one model step of it and sends exactly one
   alert.
5. A routine whose calendar source fails reports "calendar unreadable" in its brief instead of an
   empty agenda.
6. Three consecutive crashed legs park the Ticket and send one alert.
7. After 8 h asleep with an inbound backlog and 2 routine occurrences due, every message is answered
   in order and each missed occurrence gets one catch-up line, never silence or a duplicate.

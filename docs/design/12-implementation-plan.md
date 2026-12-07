# 12 · Implementation plan

How to build daemon in phases, each ending with something usable and a test gate.

**Build status (2026-11-10).** Phases 0–8 are built in `C:\deepseek\daemon` (one branch per phase,
`phase-0` … `phase-8`; 76 test files, 466 tests, 4 skipped, run on 2026-11-10).
`C:\deepseek\daemon\PROGRESS.md` is the source of truth for what passed, with evidence (E1–E20), the
deviations from these docs (V1–V43) and the design gaps (G1–G9; G10 was found on 2026-11-10 by
reading the code and is recorded in `00-README.md`). Exit items still open, all waiting
for the owner: S6, S7, S8 and S14 by principal and relay test 2 by principal (the Q16 hands
install), the live gateway tests (bot tokens, Q3), a week of observe mode on a real group, two weeks
of learning nights (learning is opt-in and off), Evolve's data gate (four weeks after that),
attention tests 7, 9 and 11, and the routine week (2026-11-15). Passed since the last revision of
this paragraph: the logged-off reboot test (Q19, 2026-11-09) and the first live dream.

**Next: Phases 9–11 below, proposed on 2026-11-10.** Phases 9 and 10 are built (their "As built"
notes below; `PROGRESS.md` has Phase 10b, which finished the service desk). Phase 11 is designed
in doc 18 and built through step 11.10 (`phase-11`; 11.11–11.12 are owner items). They are ordered by what they give the owner per unit of work. Phase 9
comes first because it needs no data to accumulate and almost no model quota, while Phases 6 and 8
wait for weeks of nights.

Estimates assume one engineer working with a coding agent, in focused weeks. They are planning
numbers, not commitments.

## 0. Ground rules for the build

- **New repo**, `C:\deepseek\daemon\` (pnpm workspace, TypeScript run directly by Node 24 type
  stripping with no build step (V3); vitest, and strict `tsc --noEmit` as the lint, because
  `typescript-eslint` is not in the local store (V2)). dsh stays at a pinned commit and is never
  edited (N-1).
- **One package per component** (doc 11 §2), each with a README in dsh's format (Summary, Use this
  package, Model Experience, Known limitations), because dsh's own agents read package READMEs to
  work on compositions.
- **Every phase ends with**: unit tests, an integration test against a real dsh host with fake
  platform adapters, the security suite rows that apply (doc 09 §8), and a short demo script.
- **Fake adapter first.** A `@daemon/adapter-fake` adapter (in-memory chat) comes before any real
  platform, so every flow is testable without network.
- **Policy before code.** Caps, routes, timers and prices live in Policy revisions from day one, so
  tuning never needs a code change.

## Phase 0 · Foundations (1 week)

**Goal:** an `daemon` profile boots with an empty daemon bundle, a model-free kernel that owns durable
storage, and a supervisor that starts at boot.

| Work | Package |
|---|---|
| daemon repo skeleton, build, test, lint; dsh pinned as a dev dependency by path | repo |
| `daemon` profile template (`package.json` bundles: base, web-app, os-bundle), own `DSH_HOME` (`~/.daemon`), install script | `@daemon/bundle` |
| **Kernel skeleton (D-31):** `<OS_HOME>` paths, `os.yaml`, ids, `os.db` (`node:sqlite`, WAL) as sole writer with versioned schema and migrations, Policy store (revisions), ledger API, named-pipe RPC (DACL owner + SYSTEM), clock | `kernel/` |
| Host side: kernel RPC client, read-only `os.db` handle (`-shm` pre-created) | `@daemon/core` |
| Health for kernel and host | `kernel/`, `@daemon/core` |
| Supervisor: start kernel then host, health, restart with backoff, STOP file, log rotation; Task Scheduler **boot-start (S4U)** install script | `supervisor/` |
| **Quota unit (D-32):** published credit table in Policy, `quota_scale` learner from the owner's Codex logs, weekly-% conversion, health metrics (WAPE, signed error, share of days under-predicted) | `@daemon/budget` |
| Docs: restate every budget in weekly-% (done in this design: doc 05 §10, doc 10 §9, Q7) | — |
| `MessageSourceMap` declarations (`gateway`, `relay`, `memory`, `learner`) | `@daemon/core` |

**Exit tests:** `dsh --profile daemon --dump-config` shows the bundle; kernel and host boot under the
supervisor; `kill -9` of the host leaves the kernel running and the host restarts; any `os.db` write
not made by the kernel fails the suite; a separate host process opens `os.db` `readOnly` and sees
a kernel commit; STOP keeps it down; **reboot without logging on starts the stack** (if not, Q19);
the quota unit's prequential check runs on the owner's existing Codex logs and reports its health
metrics.

## Phase 1 · Gateway, Telegram, Discord, the Desk and minimal memory (3–4 weeks)

**Goal:** chat with dsh from Telegram and Discord like Hermes: a burst Desk per chat (per Person in
shared channels) over the Book, `/new`, approvals and questions as buttons, durable in and out,
edits from chat, Level 0 memory from day one, and workers that cannot read secrets.

| Work | Package |
|---|---|
| Gateway in the kernel: Envelope, adapter registry, `enqueue` with purpose/cap validation; host-side `ctx.gateway` client; durable Trigger claims pushed to the host; restart ack when the host is down | `kernel/`, `@daemon/gateway` |
| Intake: dedupe, Thread resolution, Trigger, boot replay | `kernel/` |
| Outbox: store-then-send, FIFO per Thread, idempotency (incl. `answer:${triggerId}`), retries, hold, files instead of localhost links | `kernel/` |
| Identity: Persons, accounts, owner bootstrap, pairing codes, allow/block lists | `kernel/` |
| Fake adapter; Telegram adapter (long polling with a persisted offset, inline keyboards, reply chains, files; doc 03 §9.1) | `-gateway-fake`, `-gateway-telegram` |
| Discord adapter (Gateway WebSocket, Message Content + Server Members intents, mention rules, components, threads, WebSocket health; doc 03 §9.2) | `-gateway-discord` |
| Gate rows 1–4, 10–11 (explicit, follow-up, pair, ignore, drop), in the kernel | `kernel/` |
| **Burst Desk (D-30):** session per burst (30 min / 40 messages), per Thread + Person in shared channels (webhook-runtime creation pattern), rotation seeded by code with Book view + card/pinned + delivered tail, `os-desk` preset, `reply` tool, no-wait guard, steer on busy, `desk.mode` switch | `@daemon/desk` |
| **Book:** `book_entries`/`book_events`/`book_inbox`, `book_note`/`book_close`, Level 0 commitment rules, durable per-Ticket inbox, ack rendering quoted criteria, `contractRev` | `@daemon/kernel`, `@daemon/desk` |
| **Edits from chat:** `propose_edit` on the owner's Desk, patch file + Apply/Discard buttons, `editableRepos` Policy | `@daemon/desk` |
| **Worker principal (D-28):** the one elevated install (Q16; built as a script with a dry run, `hands-daemon\scripts\install-hands.ps1`). *As built (V15):* the hands daemon, `daemon-hands` ACP profile, host model broker, kernel egress proxy, baton RPC tools, boot audit; `quick` Tickets run in the hands world | `hands-daemon/`, `@daemon/broker`, `kernel/`, `@daemon/hands-baton` |
| Chat answerers for `approval/request` and `userQuestions` | `@daemon/gateway` |
| Chat commands: `/new`, `/status`, `/stop`, `/pair`, `/pause all`, `/resume`, `/quiet`, `/sethome`, `/platform` | `@daemon/gateway` |
| Memory Level 0: capture cursors (writes by kernel RPC), redaction, FTS5 tables, stated-fact rules, compaction episodes, rule card, card + pinned in the context slot, recall through `memory_search`, trust filter, `memory_remember`, `/remember`, `/forget`, `/memory` (doc 06 §4–§5, §7–§9) | `@daemon/memory`, `-memory-local` |

Bot setup (BotFather token, Discord application and intents) is a checklist step at the start of
this phase; tokens go into dsh credentials, never into files.

**Exit tests:** gateway tests 1–6 (doc 03 §12) on both adapters; attention tests 4, 6, 7, 8, 9,
11 and 12 (doc 04 §9); memory tests 1, 2, 3 and 7 (doc 06 §13); security S1, S5, S6, S8, S9, S14,
S15 and the boot audit (doc 09 §8). Demo: ask a question in Telegram, then in Discord, and get
answers; ask for a one-line file change and apply the attached patch by button (two messages in
total); say "remember I prefer PowerShell" and see it recalled after a rotation with zero memory
model calls.

**What you can use after Phase 1:** a Hermes-style Telegram and Discord front end to dsh, with dsh's
full coding abilities behind approvals, and memory that costs nothing.

## Phase 2 · Tickets, budgets and routines (2 weeks)

**Goal:** real work runs in the background as Tickets with Mandates and budgets; routines run on a
schedule and deliver to chat.

| Work | Package |
|---|---|
| Tickets, Mandates, stage derivation, revalidation, durable inbox, hand-back | `@daemon/kernel` |
| `quick` and `task` classes in the hands world (host-driven rounds, V19), with the hands daemon, model broker, egress proxy and baton RPC tools moved here from Phase 1 (V15); workers run as the owner until the Q16 install (V17) | `@daemon/relay` (first slice) |
| Desk ticket tools: create, status, message, stop | `@daemon/desk` |
| Budget meter: weekly-% (unit from Phase 0), wall time; `agent/pre-step` enforcement; alerts | `@daemon/budget` |
| Routines: `routines/*.md` compiler → kernel clock entries; standing-order Mandates; occurrence-id idempotency; catch-up lines after sleep | `@daemon/kernel`, `kernel/` |
| Digest delivery and quiet hours | `@daemon/gateway`, `-routines` |
| Panel v0: three questions, header numbers | `@daemon/panel` |

**Exit tests:** attention tests 1 and 5 (attention 3 needs the Router and Evals, so it is in Phase 5 only, G3); relay test 4 (budget); security S10; a morning-brief
routine delivers daily for a week without intervention; "name unreadable sources" works.

## Phase 3 · Memory Level 1: reasoning on the selected model (2 weeks)

**Goal:** Honcho-quality people memory with no extra provider: derivation, consolidation and
questions run as dsh subagents on the model the owner picked in the model selector.

| Work | Package |
|---|---|
| `os-memory` and `os-memory-ask` presets (persona only / `memory_search` only; no memory block) | `@daemon/bundle` |
| Deriver: idle/`/new`/nightly triggers, `ctx.subagents.startActivation` with parent = Desk, no `agentOptions`, `ConclusionBatchSchema`, caller delivery; host-session fallback with copied model selection | `@daemon/memory` |
| Validator: exact-quote evidence, speaker rule for `explicit`, premises for `deductive`, instruction scan, caps; rejections to the ledger | `@daemon/memory` |
| Dream: nightly merge, supersede, inductive facts, card rewrite (validated, previous card kept) | `@daemon/memory` |
| `memory_ask` via the ask subagent | `@daemon/memory` |
| Level 1 budget, priority below Desk and checker, automatic fallback to Level 0, `/memory` reporting | `@daemon/memory`, `-budget` |
| Verify on dsh 0.2.2-rc.1: child inherits the Desk's provider/model; caller delivery does not wake the Desk | tests |

**Exit tests:** memory tests 1–7 (doc 06 §13); security S3. (Memory test 8 replays a Consolidate run, so it moves to Phase 6, G5.)

**Optional later (not scheduled):** a Honcho provider (`@honcho-ai/dsh-honcho` or
`@daemon/memory-honcho`) if the owner ever wants Honcho's embeddings or shared memory with other
tools (doc 06 §11).

## Phase 4 · Relay campaigns, checker and watchdog (3 weeks)

**Goal:** multi-hour and multi-day work that survives crashes and is judged by a separate checker.

| Work | Package |
|---|---|
| Baton creation, planner leg 0 (contract + task ledger), `passes` guard | `@daemon/relay` |
| Leg runner: fresh session per leg, ritual prompt, `whenIdle` + report read, concurrency caps with a reserved slot | `@daemon/relay` |
| Checker: `os-checker` preset on the same Codex route at high effort, fresh narrow context, code-first verdicts, reproducible passes, verdict tool, 1-in-10 spot audits (doc 05 §6) | `@daemon/relay` |
| Watchdog: heartbeat + second signal, triage restart, halt after N | `@daemon/relay` |
| Context keeper: per-route compaction policy, flush-before-compact, two-compactions reset | `@daemon/relay` |
| Human gate: standing-order check, `os-reviewer` answerer, park and take ready work | `@daemon/relay` |
| `task` → `campaign` upgrade | `@daemon/relay` |
| Panel: Ticket timeline (legs, checks, outbox, ledger) | `@daemon/panel` |

**Exit tests:** relay tests 1–6 (doc 05 §13); security S7, S8; a real 10+ task campaign in a test
repo completes across at least one forced host kill.

## Phase 5 · Router and the evaluation lane (1–2 weeks)

**Goal:** the agent watches group chats, GitHub and email in observe mode and acts only on rules
the owner switches to auto.

| Work | Package |
|---|---|
| Gate rows 5–9, 12–13; Policy rules file; accept modes | `@daemon/kernel` |
| Router session, candidate cards, batch `decide`, rule-judgement validation, evidence check | `@daemon/router` |
| Policy change handling: discard and re-queue Evals, notices, revalidation | `@daemon/router`, `-tickets` |
| Would-accept review in panel; `/mode` command | `@daemon/panel`, `-gateway` |

**Exit tests:** attention tests 1–3 (doc 04 §9); a week of observe mode on one group with a
would-accept review.

## Phase 6 · Learner: Capture and Consolidate (3–4 weeks)

**Goal:** the agent proposes lessons and only keeps the ones replays prove.

| Work | Package |
|---|---|
| Origin projection; skill-load tracking | `@daemon/origin`, `-learner` |
| Capture triggers, episode segmentation, `os-reflect` preset, candidate staging, never-capture list | `@daemon/learner` |
| Replay builder from finished Tickets and exchanges; holdout split; eval directory under a separate Windows account | `@daemon/learner` |
| Replay runner: `dsh headless` children, temp worktrees, `daemon-replay` profile (credentials re-enabled for the model only, no platform credentials), throwaway memory | `@daemon/learner` |
| Gates G1–G3; narrowing; rejected buffer; edit budget | `@daemon/learner` |
| Skill library provider with scope filtering, counters, pin/lock, archive | `@daemon/skill-library` |
| Ledger lineage rollback; drift monitor (learning, retention, memory A/B, attention) | `@daemon/learner` |

**Exit tests:** learner tests 1–6 (doc 07 §12); memory test 8 (doc 06 §13, G5); security S4; two weeks of nightly runs with a
digest line each night and at least one admitted, measured skill.

## Phase 7 · More gateways (2–3 weeks, can run in parallel with 5–6)

Slack (Socket Mode), email (IMAP IDLE + SMTP with DKIM/SPF checks), GitHub (dsh webhook adapter →
Intake), Web UI bridge polish. (Telegram and Discord are already in Phase 1.) Each adapter repeats
gateway tests 1–6 with its platform specifics.

## Phase 8 · Evolve (research track, after 4+ weeks of Phase 6 data)

Prompt and skill search with an archive, parent selection and Pareto front; locked evaluator repo;
canaries; hidden holdout with gap monitor; safety suite as G6; staged rollout with auto-rollback;
harness changes only as PRs. Starts only if Consolidate's retention curve is stable. *As built (V40):* the scaffolding (archive, evaluator layout, canaries, gap monitor, staged rollout, the data gate in code), all off; the phase itself waits for the data. *Completed (V43, 2026-11-10):* the search loop, reflective mutation, safety suite as G6, staged rollout serving and harness branches, still behind the gate.

## Phase 9 · The short loop (2–3 weeks; proposed 2026-11-10)

**Goal:** what daemon learns today reaches tomorrow's session: measured facts about the machine and
the repository in front of every fresh leg, and an owner correction live as a rule within minutes
(doc 16). Almost all of it is kernel code with no model call.

| # | Work | Package |
|---|---|---|
| 9.1 | Sites and field notes: `sites`, `site_facts`; the hands daemon's `probe` op (fixed templates); machine probe at boot and daily; site probe on first attach and on a manifest change; expiry | `kernel/src/sites/`, `hands-daemon/`, `packages/contract` |
| 9.2 | The brief: kernel RPC `brief.for`; rendered in front of the ritual prompt and recorded in `leg_briefs`; the checker's short form; `DAEMON_SITE`. With only 9.1 and 9.2 built it holds the site sheet | `packages/relay`, `kernel/` |
| 9.3 | Reading outcomes: observed commands, limit classes and `tool-missing` names from each leg's session log; `verified` commands from passed command criteria | `packages/learner` (origin projection), `kernel/src/sites/` |
| 9.4 | House rules: `form: rule`, `surface`, `sites` scope and the `trial` and `suspended` statuses in the library; the reflection's `rule` kind; `/teach`; `/wrong` captured under `learner.short.enabled`; the never-capture redirect to a probe | `kernel/src/learner/`, `packages/learner`, `packages/contract` |
| 9.5 | Lesson cards: card, Keep / Discard at gate time, the card cap, `/lessons` (with "Use for work" on pinned facts), the "Replaces" match; `rule_propose` on the owner's Desk; house rules with surface `chat` in the Desk's context slot | `kernel/src/learner/`, `kernel/src/gateway/`, `packages/desk` |
| 9.6 | Probation: exposures from `leg_briefs`, good exposures and harm marks at Ticket end and on corrections, promote, suspend, expire, `/skill restore`; trial rules on Consolidate's work list when replays exist | `kernel/src/learner/` |
| 9.7 | Standing answers: `decision_log`, the "Always" button, Policy `standing`, `/standing` | `kernel/src/tickets/human-gate.ts`, `kernel/src/policy/` |
| 9.8 | Reactions: the `reaction` Envelope; Telegram, Discord and panel chat first | `packages/adapter-*`, `kernel/src/gateway/` |
| 9.9 | Scorecard and friction log: weekly computation, `scorecards`, `/score`, the digest line, `daemon_status` sections | `kernel/src/scorecard.ts`, `kernel/src/self-status.ts`, `packages/panel` |

Build 9.1–9.3 first: they need no owner decision and no model, and every later Ticket benefits.

*As built (2026-11-10, branch `phase-9`, V44–V46, G11):* the owner accepted the proposal and all nine steps are built
(82 test files, 490 passed); live E21 ran the machine probe and `/teach` on the owner's install at schema v26. Not built:
"Use for work" on pinned facts, trial rules on Consolidate's work list, the fetch-host standing answer, reactions on
Telegram and Discord, and the panel sections. The live `/wrong` → Keep → brief check and the week-later scorecard are
owner items (`PROGRESS.md`).

**Exit tests:** short-loop tests 1–11 (doc 16 §13); security S16, S17, S18 (doc 09 §8). Live: a
`/wrong` followed by Keep puts the rule into the next Ticket's brief within five minutes; `/teach`
makes no model request; a week later the scorecard reports environment errors per leg on the
daemon site against the week before the brief (with counts, whichever way it went).

**What you can use after Phase 9:** corrections that stick the same day, workers that start
knowing the machine, fewer repeated questions, and a weekly number for whether it is getting
better.

## Phase 10 · The service desk (3 weeks; proposed 2026-11-10)

**Goal:** daemon watches the owner's repositories and machines by code, speaks only when something
changes, and can be given routines and watches from chat (doc 17).

| # | Work | Package |
|---|---|---|
| 10.1 | Adoption: `/adopt`, `/sites`, `site_adopt`, the adoption card, the folder-mode standing answer, "Find the commands" | `kernel/src/sites/`, `packages/desk` |
| 10.2 | Watches: the file compiler, the probe kinds, the state machine with `failAfter` and `recoverAfter`, the flap guard, `unknown`, sleep and pause behaviour, `/watches` | `kernel/src/watches/`, `hands-daemon/` |
| 10.3 | Incidents and `then`: the `on-watch` timing kind, the standing-order Ticket with the probe output as quoted data and the probe as a criterion, one Ticket per incident | `kernel/src/watches/`, `kernel/src/routines/`, `kernel/src/tickets/` |
| 10.4 | Proposals from chat: `routine_propose`, `watch_propose`, `file_proposals`, the code-written summary, the danger scan, Apply writing the stored bytes; `/routines`, `/routine on\|off` | `packages/desk`, `kernel/` |
| 10.5 | The starter pack in setup and at adoption | `packages/setup`, `kernel/src/watches/` |
| 10.6 | Self-care: self-watches as incidents; the backup job with verification | `kernel/src/watches/`, `kernel/src/backup.ts` |
| 10.7 | The weekly report; panel sections (incidents, watches, lessons, scorecard) | `kernel/src/scorecard.ts`, `packages/panel` |
| 10.8 | Self-work: the daemon repository as a site, the "Draft a fix" button, forced copy mode, the suite as a criterion, sensitive paths flagged | `kernel/src/scorecard.ts`, `kernel/src/tickets/` |

**Exit tests:** service-desk tests 1–10 (doc 17 §12); short-loop test 12; security S19, S20. Live: a
week with at least three watches on, zero weekly-% spent by healthy runs, one forced failure opened
and closed as a single incident, the first weekly report, and one restore of a backup into a
scratch `DAEMON_HOME`.

*As built (2026-11-10, branch `phase-10`, V47–V48):* all eight steps are built (84 test files, 505 passed); live E22
ran the self-watches, the first backup with a restore into a scratch home, and `/adopt` of the daemon repository at
schema v27. Not built: "Find the commands", the `ci`/`cert`/`up` starters and setup's "Starter services", the `host`,
`quota-health` and `boot-audit` self-watches, the panel's lessons and scorecard sections. The week-long live exit is an
owner item (`PROGRESS.md`).

**What you can use after Phase 10:** "tell me when it breaks, and look into it", from chat; a
weekly report; backups.

## Phase 11 · One brain, many machines (doc 18; Q29 answered: dual; 11.1–11.10 built 2026-11-11)

**Goal:** one assistant across the laptop and the VPS. The brain is the VPS when daemon is hosted
there and the laptop when it runs only locally; the other machine lends its hands over a link it
dials out on; a Ticket for a sleeping laptop waits honestly and starts when it wakes; the brain
can move between the two installs from a backup bundle (doc 18). The adversarial debate first
planned for this phase was not held: doc 18 is the design pass only. A local-only install needs
none of this and must behave as before after every step.

| # | Work | Package |
|---|---|---|
| 11.1 | `install.yaml` and the role; migration 0028 (`deployment`, the site and Ticket columns, the link tables); the kernel's start guard for role and seal; the supervisor starting children by role | `packages/contract`, `kernel/`, `supervisor/` |
| 11.2 | Machine sites by install id; repo sites know their machine; Tickets know where they run; every hands command line composed for the site's shell, not the composing process's | `kernel/src/sites/`, `packages/relay`, `kernel/src/watches/` |
| 11.3 | The direct file reads listed in doc 18 §1 behind hands operations (`probe` kinds `layout`, `disk`, `file-age`; `work` `prepare`, `observe`, `log`), used for the local machine too | `hands-daemon/`, `packages/relay`, `kernel/src/sites/` |
| 11.4 | The Linux worker principal: `install-hands.sh` (dry run, `--apply`), the two units, the nftables rule, fixed loopback ports, the Linux branch of the boot audit; a proxy credential for watch runs (V47) | `hands-daemon/`, `kernel/src/hands/` |
| 11.5 | The link: stream framing, the hub in the kernel, the site link process, pairing, signatures, heartbeat, backoff, the version check | `kernel/src/link/`, `site-link/`, `packages/contract` |
| 11.6 | Remote legs: per-site endpoints in the relay, the three forwarders, the library push, a dropped link ending a leg `interrupted` | `packages/relay`, `site-link/` |
| 11.7 | `site-offline`: the derived stage, the ack sentence, checks and watches on an unlinked site, `/sites`, the panel line | `kernel/src/tickets/`, `kernel/src/watches/`, `kernel/src/panel/` |
| 11.8 | Offered folders, `/adopt <site>:<folder>`, the copy-mode result message, the `--write` grant | `site-link/`, `kernel/src/sites/` |
| 11.9 | Moving the brain: the seal, `/brain handover`, `daemon brain import`, the kernel applying a staged bundle, the import report, the time-zone guard, epochs and token fingerprints | `kernel/src/backup.ts`, `kernel/src/brain/`, `packages/setup` |
| 11.10 | Quota on a brain with no Codex CLI logs; the `grant` self-watch | `packages/broker`, `kernel/src/budget/`, `kernel/src/watches/` |
| 11.11 | Deployment, all owner items: the Caddy link host and the Linux install on the VPS, the Q16 install on the laptop, the handover, `daemon site join` and `offer` | the two machines |
| 11.12 | The live exit | — |

Build 11.1–11.3 first: they change nothing an owner can see, and they keep the largest risk, a
regression in the local path, inside the existing suite. 11.4 depends on none of the others. 11.9
can be built and tested on one machine with two homes, as E22's restore was.

**Exit tests:** one-brain tests 1–19 (doc 18 §12); security S6, S8 and S14 by principal on Linux
(in S14 the lookup of a new host name must fail there), and S21 to S27 (doc 18 §9.3). Live, with
the brain on the VPS and the laptop joined as a site: a message sent while the laptop sleeps is
answered by the brain; a request for work in a laptop folder gets one ack with the offline
sentence, and a leg starts within two minutes of wake; one planned handover in each direction with
equal row counts and no message answered twice. Needs the owner: the Q16 install on the laptop
(doc 18 §7.3), the Linux install on the VPS (Q33), and Q31 to Q37 (doc 14).

**What you can use after Phase 11:** an assistant that answers while the laptop sleeps, work on
laptop folders that waits and starts at wake, and a brain you can move between the two machines.

## Milestones

| Milestone | After | You can |
|---|---|---|
| M1 "Hermes on dsh" | Phase 1 | Chat with dsh from Telegram and Discord, approve actions by button, free Level 0 memory |
| M2 "Background worker" | Phase 2 | Hand off tasks, get results, run daily routines, stay within budgets |
| M3 "Knows you" | Phase 3 | Derived, consolidated memory of people on your selected model |
| M4 "Long runs" | Phase 4 | Multi-day campaigns that survive crashes, judged by a checker |
| M5 "Ambient" | Phase 5 | Observe-mode watching of groups and repos |
| M6 "Gets better" | Phase 6 | Measured, reversible self-improvement |
| M7 "Learns today" *(proposed)* | Phase 9 | Correct it in the morning and see the rule applied in the afternoon; workers that know the machine |
| M8 "Runs the shop" *(proposed)* | Phase 10 | Have things watched for free, get one incident per failure, ask for routines and watches in chat, read a weekly report |
| M9 "Always on" *(proposed)* | Phase 11 | One assistant across the laptop and the VPS that answers while the laptop sleeps |

## Dependency graph

```text
P0 ─► P1 ─► P2 ─┬─► P3
                ├─► P4 ─► P6 ─► P8
                └─► P5
P1 ─► P7 (adapters can start once the gateway seam is stable)

Proposed:
P4 ─► P9.1–9.2 (sites, field notes, the brief)
P6.1–6.3, 6.6 (learner store and G1, origin projection, Capture, library) ─► P9.3–9.9
P9 ─► P10 ─► P11.1–11.3 ─► P11.5–11.10 ─► P11.11–11.12
P2 ─► P11.4 (the Linux worker principal; joins at P11.11)
```

Phase 9 stands on Phase 6's store, G1, Capture and library, all built. It does not need replays,
Consolidate's nights or Phase 8. In a build from scratch it would come before them (W12 in the
design debate: the owner's first priority was scheduled last).

Phases 3 and 4 are independent after Phase 2 and can be swapped. Phase 3 comes first here because
it is smaller and memory was a stated priority.

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| dsh breaking changes during the build | High | Medium | Pin commit; adapters around experimental APIs; upgrade only between phases |
| Codex route limits or token rotation conflicts (C-4); every role **and the owner's own Codex CLI** share one Plus allowance (C-11), which the owner already exhausts alone | **High** | High | Budgets in weekly-% from published credits (D-32); per-role priority (Desk and checker first, memory Level 1 and Consolidate last); owner chooses the default model and whether to buy credits (Q7); separate grant if possible; `checkerRoute` can move to a second provider without code |
| The S4U boot environment cannot run the stack | Medium | Medium | Phase 0 boot test; stored-password fallback (Q19) |
| Worktree + DNS exfiltration by an injected agentic worker | Low–Medium | Medium | Accepted residual (doc 01 §5, Q17); egress allowlist, no credentials in the hands world, S14 reports it |
| The model broker breaks on a Codex wire change | Medium | Medium | Tools-only hands-world fallback that never gives workers the grant |
| Laptop asleep ≈ 41%: nothing answers | Certain | Medium | Honest availability, catch-up lines on wake; second host only by owner choice (Q18) |
| Same-model checker misses what the worker missed (Q2) | Medium | Medium | Fresh narrow context, code-first verdicts, reproducible passes, spot audits (doc 05 §6); track checker-passed failures found later |
| Level 1 memory derives wrong facts on a weaker selected model | Medium | Medium | Exact-quote validation, rejection-rate monitoring, Level 0 fallback, memory A/B in the drift monitor |
| Replay network isolation on Windows | Low | Medium | Replays run in the hands world behind the per-SID firewall rule and egress allowlist (D-28) |
| Learner admits noise because replays are few | Medium | Medium | Minimum replay counts per scope; drift monitor; edit budget; start with narrow scopes |
| Attention creep (too many messages) | Medium | High | Code-enforced purposes and caps, attention budget, digest default for non-explicit work |
| Long-running host memory leaks | Medium | Medium | Planned nightly host restart by the supervisor when idle (sessions are durable; the kernel keeps intake and outbox running) |
| *(Phase 9)* The owner approves rules without reading them | Medium | Medium | 400-character rules shown in full; G1 before any card; three cards a day; probation suspends on harm; one-command rollback. Declared residual (doc 09 T14) |
| *(Phase 9)* Probation suspends good rules on unrelated failures | Medium | Low | A suspension is one digest line and one `/skill restore`; marks need an exposure before the failure |
| *(Phase 9)* The brief grows into a second system prompt | Medium | Medium | A hard token budget; rules pushed only in scope; most specific first; the scorecard shows rules never exposed, which expire |
| *(Phase 10)* Watches become noise | Medium | High | Silent runs; `failAfter`; one incident per failure; flap guard; digest by default; the attention budget applies |
| *(Phase 10)* A `command` probe runs as the owner until Q16 | Certain until Q16 | Medium | Owner-authored or owner-applied files only; the danger scan on proposals; the card shows the exact line |
| *(Phase 11)* Moving the direct file reads behind hands operations breaks the local path | Medium | High | Steps 11.1–11.3 change nothing an owner can see and run under the existing suite before any network code exists |
| *(Phase 11)* After a forced takeover the old brain returns and both act | Low | Medium | Tokens and the grant never travel; old tokens are refused by fingerprint; an old hosted brain is told through the site key and seals itself. Declared residual for a laptop that was a local-only brain (doc 18 §6.6) |
| *(Phase 11)* Direct mode on a remote site lets whoever controls the brain change files the owner later runs | Low | High | Direct mode is granted on the site (`offer --write`), read-only is the default, and the grant denies writes to `.git/hooks` and `.git/config` (doc 18 §9.2) |
| *(Phase 11)* The two installs stay two assistants until the handover | Certain until step 11.11 | Medium | One bot token per install; the VPS's chat adapters stay off until the owner decides Q31 |

## Owner decisions before Phase 0

Answered on 5 Nov 2026: Q1 built-in memory on the selected model, no
separate LLM; Q2 checker on the same Codex route; Q3 Telegram and Discord in Phase 1, bot setup
when the phase starts; Q4 repo at `C:\deepseek\daemon` (local git). The 7 Nov design debate added
D-28 to D-32 (`../debate/SYNTHESIS.md`). Before Phase 0 the owner still decides Q7 (default model,
budgets in weekly-%, whether to buy credits). Q16 (the elevated install) is needed by Phase 1 and
Q19 after the Phase 0 boot test. Other questions wait for their phase.

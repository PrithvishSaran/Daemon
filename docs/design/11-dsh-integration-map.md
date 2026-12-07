# 11 · dsh integration map

Where every daemon component attaches to DeepSeek Harness, using only documented extension points
(`docs/architecture.md` §"Where new behavior goes"). All references are to
`C:\deepseek\deepseek-harness` at commit `fcc0ad4` (dsh 0.2.2-rc.1). Service keys were checked
against the generated Cordis surfaces in `docs/subsystems/*.md`.

## 1. dsh capabilities daemon relies on

| dsh capability | Service key / event | Used by | Reference |
|---|---|---|---|
| Live agents: create, followup, steer, inject, whenIdle, dispose | `ctx.agents`; `Agent.followup/steer/inject` | Desk (burst sessions), Router, Relay; `inject` only into a running leg (doc 04 §5) | `docs/subsystems/core.md:123–142, 195` |
| Session creation with a preset and a Workspace | `ctx.agents.create({ sessionId, meta, agentOptions, setup })` + `ctx.agentPresets.resolve/acquireScope/mount` + `ctx.workspaceRegistry.create` | Desk, legs, checker | `packages/experimental/webhook/src/session.ts:93–160` |
| Agent presets (per-role tool sets) | `dsh-agent-preset`, `dsh-agent-preset-registry`, `dsh-persona` | `os-desk`, `os-router`, `os-worker`, `os-checker`, `os-reflect` | `packages/preset/*/README.md` |
| Permission presets (sandbox + approval together) | `ctx.permissionPresets` | All roles | `packages/interaction/permission-presets/README.md` |
| Durable session log, model-visible means logged | `ctx.sessions`, `session/event` | Trace, learner | `docs/architecture.md` §Session log |
| Merge-extensible message sources | `MessageSourceMap` | Origin labels | `packages/llm/llm/src/message.ts:110` |
| Turn hooks | `agent/pre-step` (waterfall), `agent/turn-stopping` (serial) | Budget meter, no-wait guards | `docs/architecture.md` §Turn flow |
| Tool pipeline hooks | `tools/pre-execute`, `tools/execute`, `tools/post-execute`, `tools/result`, `ctx.tools.guard()` | Desk no-wait guard, `passes` guard, skill-load tracking, reviewer | `docs/cookbook/extension-cookbook.md` |
| Tool registration | `ctx.tools.register`, `defineTool` | All daemon tools | `docs/cookbook/adding-a-tool.md` |
| Approvals with composable answerers | `ctx.approval`, `approval/request` (waterfall) | Chat approval answerer, `os-reviewer` | `packages/interaction/user-approval/README.md` |
| Structured questions | `ctx.userQuestions.ask/askTimed` | Chat question presenter | `packages/interaction/user-questions/README.md` |
| Human commands | `ctx.commands` | Chat commands | `docs/subsystems/commands.md` |
| Scheduling | `ctx.schedule` (7 timing kinds; targets `session`, `new_once`, `new`) + `dsh-tool-schedule` | **No longer used for routines or digests**: the kernel clock runs them with the same timing kinds and creates Tickets directly (D-31) | `docs/subsystems/schedule.md` |
| Same-session goals | `ctx.goals` + `dsh-goal-round-driver` + `dsh-tool-goal` | `task` Tickets | `docs/subsystems/goal.md`, `packages/goal/goal-round-driver/README.md` |
| Subagents | `ctx.subagents` (spawn, fork, ACP, Codex, Claude Code providers) | Worker helpers; the **ACP provider** drives hands-world legs (`dsh --profile daemon-hands acp` spawned by the hands daemon as `dsh-hands`), or a daemon ACP client if progress events are missing | `packages/subagent/subagent/README.md` |
| Subagent activation with preset, schema and inherited model | `ctx.subagents.startActivation({ parent, prompt, agentPreset, outputSchema, agentOptions?, signal })`; omitted `agentOptions` → in-process child takes the parent's options; caller delivery suppresses the parent notice | Memory Level 1 (deriver, ask) on the owner's selected model | `docs/subsystems/subagent.md:73–125, 198` |
| Background jobs | `ctx.jobs` | Long commands in legs; watchdog second signal | `packages/jobs/jobs/README.md` |
| Compaction | `ctx.compaction`, `compaction/start\|summary\|end` events, `dsh-compaction-basic` per-route policy | Context keeper, memory flush | `docs/subsystems/compaction.md`, `packages/compaction/compaction-basic/README.md` |
| Skills registry | `ctx.skills`, `SkillProvider` | Skill library provider | `docs/subsystems/skills.md` |
| Workspace instructions | `dsh-agent-instructions` (AGENTS.md chain) | Baton AGENTS.md for legs | `packages/context/agent-instructions/README.md` |
| Session search | `ctx.sessionQuery` + `dsh-session-query-sqlite` | Capture, Consolidate mining | `packages/session-query/session-query/README.md` |
| Projections | `ctx.sessionProjections` | Origin index, panel state | `packages/session/session-projection/README.md` |
| Storage domains | `ctx.storageDomain` over `storage-sqlite` | Small settings only (`os-config`); work state lives in `os.db` via `node:sqlite`, as in the superagent prototype | `packages/storage/storage-domain/README.md`, doc 08 §3 |
| Cache-safe dynamic prompt context | `ctx.systemPrompt.context()` (lands after retained history, logged when changed) | Memory block, Ticket scope reminders | `../sources/dsh-honcho/ARCHITECTURE.md` §Injection; `packages/core/system-prompt` |
| Per-agent prompt sections | `agent.ctx.systemPrompt.section()` | Role policy text per session | Superagent `src/app/sessions.ts:244` |
| Honcho memory plugin (third party, optional) | `@honcho-ai/dsh-honcho` | Only if Honcho is added later; its capture/injection techniques are reused by `@daemon/memory` | `../sources/dsh-honcho` |
| Credentials | `ctx.credentials` (references resolved at use); credentials-local `path` | Host model broker, memory provider; the kernel runs outside dsh and reads the same store file read-only, then the environment (V9). Both the owner's dsh and the daemon host point `path` at the one `~/.dsh/.credentials.yaml`, so refreshes run under the store's cross-process lock | `docs/subsystems/credentials.md`, `docs/config-catalog.md:842–846` |
| LLM route base URL | llm-pi-ai `openai-codex` route `baseURL` | Hands-world children call the host model broker on loopback with a per-Ticket placeholder; the broker attaches the real grant | `packages/llm/llm-pi-ai` |
| Job objects | `dsh-win32-process` | Hands daemon: memory cap and `KILL_ON_JOB_CLOSE` per leg | `packages/sandbox/sandbox-windows-acl/README.md:98` |
| Token metering | `ctx.tokenMeter` | Budget meter, converted to weekly-% from the published credit table (D-32) | `docs/subsystems/token-meter.md` |
| Web server routes | `ctx.webServer` (isolated second server pattern) | Health route, webhook ingress | `docs/user/guide/github-review.md` |
| Webhooks | `ctx.webhookRuntime` + `dsh-webhook-github` | GitHub adapter | `docs/subsystems/webhook.md` |
| Worktrees | `dsh-worktree` (experimental) | Ticket worktrees | `packages/experimental/worktree` |
| Headless runs | `dsh headless --permission-mode … --approval-policy never --json` | Replays | `packages/experimental/auto-review/README.md` §Headless supervision |
| Auto review (optional reviewer) | `dsh-experimental-auto-review` | Human gate stage 2 | same |
| Web client extension | `ConversationNodeDefinition`, client plugins | Panel | `docs/subsystems/conversation.md`, `docs/subsystems/web-client.md` |
| Profiles and bundles | `dsh plugin --profile daemon add file:…`, `cordis.patch.yml` | Packaging | `docs/architecture.md` §Profiles and bundles |

## 2. daemon packages

| Package | Kind | Claims | Injects |
|---|---|---|---|
| `@daemon/bundle` | bundle (`dsh.bundle` patch) | — | Composes everything below and the presets |
| `kernel/` | plain Node program (not a Cordis plugin; D-31) | — | Sole `os.db` writer; adapters, intake, outbox, gate, Ticket/baton/Book store, clock, egress proxy, hands control; named-pipe and loopback RPC |
| `hands-daemon/` | plain Node program running as `dsh-hands` (D-28) | — | Spawns `daemon-hands` ACP children in Job objects |
| `@daemon/core` | service | `ctx.os` (paths, ids, kernel RPC client, read-only `os.db` handle, policy store, ledger API) | `storageDomain` (settings only) |
| `@daemon/broker` | service | — | Host-side model broker for hands-world requests: placeholder → real grant, Ticket and tier tags | 
| `@daemon/hands-baton` | tools (loaded in hands-world children) | — | Baton RPC tools calling the kernel with a per-Ticket bearer |
| `@daemon/gateway` | service (seam definition; host-side client of the kernel's gateway) | `ctx.gateway` | `os`, `storageDomain`, `agents`, `commands`, `approval`, `userQuestions` |
| `@daemon/adapter-telegram`, `-discord` (Phase 1); `-webui` (Phase 1); `-slack`, `-email`, `-github` (Phase 7) | kernel adapter modules (GitHub ingress stays a host webhook rule that hands deliveries to the kernel) | — | kernel; `credentials` (+ `webhookRuntime` for GitHub) |
| `@daemon/kernel` | service | `ctx.osGate` | `os`, `gateway` |
| `@daemon/desk` | service + preset rows | `ctx.desk` | `agents`, `agentPresets`, `workspaceRegistry`, `permissionPresets`, `gateway`, `memory` |
| `@daemon/router` | service + preset rows | `ctx.osRouter` | `agents`, `osGate`, `tickets` |
| `@daemon/kernel` | service | `ctx.tickets` | `os`, `gateway` |
| `@daemon/relay` | service | `ctx.relay` | `agents`, `subagents` (ACP), `tickets`, `goals`, `jobs`, `tokenMeter`, `approval` |
| `@daemon/budget` | service | `ctx.osBudget` | `os`, `tokenMeter` |
| `@daemon/memory` | service (seam definition) + trust filter + tools/commands | `ctx.memory` | `os`, `systemPrompt`, `sessionQuery`, `tools`, `commands` |
| `@daemon/memory` | provider: Level 0 (FTS5, rules) + Level 1 (same-model subagents) | — | `memory`, `subagents`, `agents`, `agentPresets` |
| `@daemon/memory-honcho` *(optional, later)* | provider | — | `memory`, `credentials` |
| `@daemon/learner` | service | `ctx.learner` | `sessionQuery`, `schedule`, `skills`, `os` |
| `@daemon/skill-library` | skill provider | — | `skills`, `tickets` |
| `@daemon/origin` | projection | — | `sessionProjections` |
| `@daemon/kernel` | routine compiler (kernel clock entries) | — | `tickets` |
| `@daemon/panel` | client plugin | — | `remote.*` namespaces of the above |
| `supervisor/` | plain Node program | — | — |

Remote methods for the panel use dsh's Typert gateway (`@Remote`, `TypertRemoteService`,
`docs/api-gateway.md`). Running from source uses the SRC fallback for dispatch, but the Client still
needs generated `lib/typert.remote-client.*` artifacts. That means the daemon panel needs a real
build step (`pnpm run build:lib` equivalent in the daemon repo), unlike Host-only plugins.

### Prior art: the superagent prototype is already this shape

`deepseek-ai/dsh-superagent-prototype@8c32a9d` is an out-of-tree Cordis bundle on dsh 0.2.1
(`package.json` depends on `@deepseek-ai/dsh-agent`, `-tools`, `-session`, `-system-prompt`,
`-permission-presets`, … at `0.2.1-alpha.2`). Its `cordis.patch.yml` inserts the plugin rows and
its own agent presets (a worker preset derived from dsh `standard`, with a shell that moves
foreground commands to a background job after 5 seconds). It keeps one persistent worker session
per Ticket (`worker-<ticketId>`, `src/executor/dsh.ts`), with 3 transient retries 15 s apart and a
30-minute limit on background work after a turn. daemon follows the same packaging and preset
pattern; it differs in using fresh legs for campaigns (doc 05).

## 3. Presets

| Preset | Plugins mounted (beyond the base host plane) | Permission preset | Model route |
|---|---|---|---|
| `os-desk` | persona, `reply`, ticket tools, Book tools, memory tools, read-only quick tools (read file and session search on the owner's Desk only), `propose_edit` (owner's Desk only), no-wait guard | `read-only` | desk route |
| `os-router` | persona, `decide`/`ignore`/`stop_ticket`, lookups | `read-only` | desk route |
| `os-worker` | the dsh `standard` agent plane (shell, files, subagents, jobs, browser use) + `@daemon/hands-baton` RPC tools | `workspace-write`, approval policy `never`; runs in the hands world (profile `daemon-hands`) | worker route, via the host model broker |
| `os-checker` (as built: baton role `checker` of the `daemon-hands` profile, V25) | persona, read/run/browser tools, `checker_verdict` only; code (`checks.complete`) is the only path that sets `passes` | `workspace-write` sandbox, told not to change anything; command criteria and reproductions run through the hands daemon's `exec` | same Codex route as workers, effort high (Q2) |
| `daemon-hands` | as `os-worker`, for `quick` Tickets and chat edits that need execution | as `os-worker` | worker route |
| `os-reflect` | persona, session query (read), candidate tool | `read-only` | worker route |
| `os-memory` | persona only; no tools; memory block and daemon memory capture excluded (no loop) | `read-only` | inherited from the parent Desk (Q1) |
| `os-memory-ask` | persona, `memory_search` only | `read-only` | inherited from the parent Desk (Q1) |

The `os-worker` preset should start from dsh's own `standard` preset rows so workers keep every
coding capability the Web UI has, and add the daemon rows on top.

## 4. Message sources declared

`gateway`, `relay`, `memory`, `learner` (doc 07 §3). The rest of dsh falls through unknown kinds,
as the `MessageSourceMap` contract requires.

## 5. Known friction points

| # | Friction | Impact | Plan |
|---|---|---|---|
| 1 | dsh's webhook runtime has no queue, dedupe or replay (`packages/experimental/webhook/README.md` §Known limitations) | GitHub events could be lost or doubled | GitHub rule returns `null` to dsh and hands the verified delivery to daemon Intake |
| 2 | Schedule delivery "can repeat a delivery" in a crash window between inbox write and receipt (`docs/subsystems/schedule.md` §Host delivery) | A routine could run twice | **Moot**: routines run from the kernel clock (D-31); occurrence ids still make `ticket_create` idempotent |
| 3 | Auto review treats only `source.kind: 'user'` text as user instruction (`packages/experimental/auto-review/README.md`) | Owner messages tagged `gateway` would be treated as facts, so owner-authorised actions could be denied | Option A: submit verified owner Desk messages with `source.kind: 'user'` and put gateway provenance in a separate `os-origin` record; Option B: use `os-reviewer` instead of Auto review. Decision in `13-decisions.md` D-12 |
| 4 | Goal activation is process-local and resume needs human re-arming (`docs/glossary.md` §goal activation) | `task` Tickets don't auto-continue after a host restart | **Avoided:** `task` rounds are driven by the relay from kernel records, not a dsh Goal (V19); a task that runs out of rounds or context becomes a campaign (doc 05 §1) |
| 5 | Same-world sandbox doesn't restrict reads or network (doc 09 §6) | Credentials, `os.db` and holdouts readable; workers can reach the network | **Resolved by the worker principal** (D-28): `dsh-hands` cannot read them, and a per-SID firewall rule forces egress through the kernel proxy. DNS stays a declared residual. A WSL2/container provider is no longer needed for isolation |
| 6 | Client remote types need a full build | Panel can't be pure source | **Avoided for v0:** the panel is a loopback page over kernel RPC with no build (V21) |
| 11 | dsh's `workspace-write` ACL sandbox refuses child-process pipes in a worker (`node --test` → `spawn EPERM`) | Workers and the checker's own session cannot run some contract checks | `baton_run` runs signed command criteria through the hands daemon's `exec`; the checker judges command criteria from code runs (G7) |
| 12 | dsh's pinned model catalog (pi-ai 1.3.0) lacks `gpt-6.1-terra` (`UNKNOWN_MODEL`) | The default model fails to resolve | The bundle's `openai-codex` route declares `models` (Terra with Sol's catalog attributes); remove when dsh ships Terra |
| 13 | `agent-loop` calls `.commit()` on whatever `agents.create({setup})` resolves to | A setup that returns a value breaks every fresh session's first attempt | Setup functions resolve to `undefined` |
| 7 | dsh is a developer preview with breaking changes | Upgrades can break daemon | Pin dsh commit; integration tests per upgrade |
| 8 | Experimental packages (webhook, worktree, auto-review, ralph) ship switched off and may change | Dependencies on unstable APIs | Wrap each behind a daemon adapter so a change touches one file |
| 9 | Memory Level 1 subagents need a **live** parent Agent, and the parent must not be woken by their results | A deriver after the Desk unloads has no parent; a wrongly delivered result would cost a Desk turn | Use caller delivery (`subagent.md:198`, to verify in Phase 3); when no Desk is live, run a short host session with `agentOptions` copied from that Desk's last `request/header` |
| 10 | One provider for every role (owner choice) | Desk, workers, checker, memory **and the owner's own Codex CLI** share one allowance | Per-role budgets in weekly-% (D-32) and priorities in the budget meter: Desk and checker first, memory Level 1 and Consolidate last |
| 11 | Rate-limit readings (`used_percent`) are not wired through dsh: pi-ai's `onResponse` fires only on the SSE path, and the default transport is WebSocket | The quota scale `s` cannot be read from dsh's own responses | Learn `s` from the owner's Codex CLI logs (only while Codex CLI is in use); forcing SSE gives up WebSocket continuation; header names unverified |
| 12 | The gateway leaves Cordis: adapters run in the kernel, answerers stay in the host | New integration code; every approval goes kernel → host → model → kernel | Priced in Phase 0–1 (doc 12); answerer timeout → `unavailable`, still fail closed |

## 5a. Proposed components and the seams they need (docs 16 and 17)

Almost everything proposed on 2026-11-10 is kernel code and needs no new dsh seam, which is why it
is cheap to build on the existing base.

| Component | Lives in | dsh seam |
|---|---|---|
| Machine and site probes | `hands-daemon/` (a new `probe` op with fixed command templates) and `kernel/src/sites/` | None |
| Reading outcomes for field notes (observed commands, error classes) | `@daemon/learner`'s origin projection, which already reads each leg's session log | None new (session log files, as Capture) |
| The brief for a worker leg | `@daemon/relay`: text in front of the ritual prompt, from kernel RPC `brief.for`; the relay passes `DAEMON_SITE` beside `DAEMON_TICKET_CLASS` | None (the prompt is the relay's own `followup`) |
| The brief for the owner's Desk (house rules with surface `chat`) | `@daemon/desk` | `ctx.systemPrompt.context()`, the slot the memory block already uses |
| House rules | The kernel's library writer (`kernel/src/learner/library.ts`): same files, lineage and rollback as skills. `@daemon/skill-library` leaves `form: rule` entries out of the pulled catalog | `SkillProvider`, unchanged |
| Lesson, routine, watch and adoption cards | Kernel outbox items with buttons; presses settled at gate time (as `policy.changePropose`) | None |
| `rule_propose`, `routine_propose`, `watch_propose`, `site_adopt` | `@daemon/desk`, registered like `daemon_status` and `config_change` | `ctx.tools.register` |
| Reactions | Kernel adapters (Telegram, Discord, Slack, web) | None |
| Watches, incidents, the backup job, the scorecard, the friction log, the weekly report | `kernel/src/watches/`, `kernel/src/backup.ts`, `kernel/src/scorecard.ts`, on the kernel clock; `command` probes through the hands daemon's `exec` | None |

Friction to expect: (1) `exec` and the hands snapshot start Windows PowerShell by full path, so
probes and watches need a POSIX branch before any of this runs on the VPS (G10). (2) Which shell a
worker's own dsh shell tool resolves to depends on platform and profile; the `shell` fact must be
read from the child's tool list, not assumed.

## 6. Optional upstream proposals (not prerequisites, N-1)

1. **Durable webhook intake** in `dsh-webhook`: dedupe by delivery id and replay unadmitted
   deliveries, the pattern daemon Intake implements.
2. **Budget hook**: a first-class per-session spend cap in the agent loop (today it is built from
   `agent/pre-step` + `tokenMeter`).
3. **Container/WSL execution world**: an `ctx.fs` + `ctx.subprocess` provider pair targeting WSL2,
   which dsh's seam design already supports ("pointing them at a remote sandbox moves Bash, PTY,
   and LSP with them", `docs/architecture.md` §Capability seams).
4. **Auto review instruction roles** for non-`user` source kinds with a declared trust level.

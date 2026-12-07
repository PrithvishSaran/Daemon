# 15 · Sources

Everything this design was built from, and how it was read. "Read" means the file itself was
opened in this session; nothing here is from memory alone unless marked *unverified*.

## 1. Prior research (`../prior/`)

Copied from the owner's files on 5 Nov 2026.

| File | Used for |
|---|---|
| `01-ratchet-loop-self-improvement-spec.md` (+ `.html`) | Doc 07: loops, gates G1–G7, Hermes comparison |
| `02-deepseek-superagent-attention-architecture.html` | Doc 04: gate table, router, Mandates, reply discipline, trust ladder, reliability spine |
| `03-relay-long-running-autonomous-agents-spec.md` (+ `.html`) | Doc 05: nine parts, leg ritual, crew patterns, 18 failure modes |
| `00-documentation-and-sources.md`, `README.md` | The prior research's own sources and commits (Hermes `1fcc57e`, superagent `8c32a9d`, quickstarts `8ef47d7`, and others) |

Line references that cite the superagent prototype (`src/policy.ts:168–211`, etc.) come from the
prior research page and were spot-checked against the clone below.

## 2. DeepSeek Harness (read-only)

`C:\deepseek\deepseek-harness`, commit `fcc0ad4`, dsh 0.2.2-rc.1. Not modified.

| File | What was taken from it |
|---|---|
| `README.md`, `AGENTS.md` (listing) | Developer-preview warning; run commands |
| `docs/architecture.md` | Profiles and bundles, core packages, turn flow, session log rules, "where new behavior goes" |
| `docs/glossary.md` | Seam, scope, goal, turn/step/round/exchange, Ralph loop and handoff |
| `docs/cordis-primer.md` | Dispatch modes, waterfall semantics, effects |
| `docs/api-gateway.md` | Typert Remote methods; SRC fallback; client build requirement |
| `docs/subsystems/schedule.md` | Seven timing kinds, delivery targets, catch-up, crash window |
| `docs/subsystems/webhook.md`, `packages/experimental/webhook/README.md`, `src/session.ts:93–160`, `src/index.ts:55–70` | Session creation pattern; no queue/dedupe/replay |
| `docs/subsystems/goal.md`, `packages/goal/goal-round-driver/README.md` | Goal phases, rounds, process-local activation |
| `docs/subsystems/skills.md` | Provider registry, ranks, scope layering |
| `docs/subsystems/compaction.md`, `packages/compaction/compaction-basic/README.md` | Compaction events and lock; `thresholdRatio` 0.8, `retainRatio` 0.16 defaults |
| `docs/subsystems/core.md:123–195` | `followup`, `steer`, `inject`, `whenIdle` |
| `docs/subsystems/*.md` generated Cordis surfaces | Service keys (`ctx.approval`, `ctx.schedule`, `ctx.sessionQuery`, `ctx.storageDomain`, …) |
| `docs/cookbook/extension-cookbook.md` | Hook, UI and protocol-driver plugin shapes |
| `docs/user/guide/github-review.md`, `docs/user/guide/mcp-memory.md` | Isolated webhook WebServer; MCP memory examples |
| `packages/llm/llm/src/message.ts:100–140` | Merge-extensible `MessageSourceMap` |
| `packages/interaction/user-approval/README.md`, `user-questions/README.md`, `permission-presets/README.md` | Approval answerers, fail-closed; `askTimed`; presets |
| `packages/experimental/auto-review/README.md` | Headless flags; Auto review instruction roles |
| `packages/experimental/ralph-bundle/README.md`, `tool-ralph/README.md` | Ralph as a foreground tool; unverified round reports |
| `packages/context/agent-instructions/README.md` | AGENTS.md chain and byte budget |
| Summaries of `team/agent-team`, `workflow/workflow`, `session-query/session-query`, `jobs/jobs`, `storage/storage-domain`, `sdk`, `guard/timeout-policy`, `session/session-projection`, `preset/*`, `subagent/subagent`, `schedule/tool-schedule`, `sandbox` | Capability boundaries used in docs 05, 07, 11 |
| `~/.dsh/profiles/web/cordis.patch.yml` | Current route: `openai-codex` / `gpt-6.1-sol`, effort medium |

## 3. Cloned for this design (`../sources/`)

Shallow clones, 5 Nov 2026.

| Repository | Commit | Files read | Used in |
|---|---|---|---|
| [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | `84a03014` (2026-11-05) | `website/docs/user-guide/messaging/index.md` (architecture, silence tokens, chat commands, session continuity, delivery reliability, security and pairing, bots, admin tiers, busy-input modes, clarify, background sessions, Windows Task Scheduler, circuit breaker, restart resume); `website/docs/user-guide/features/honcho.md`; directory listings of `gateway/`, `gateway/platforms/`, `plugins/platforms/` (27 adapters), `plugins/memory/`; `website/docs/user-guide/messaging/telegram.md` (cold-boot pending queue, concurrent updates, repeated `update_id`s, privacy mode, webhook mode) and `discord.md` (behaviour table, gateway model, session model, interrupts, WebSocket health, privileged intents, mention settings) | Docs 03, 04, 06, 10; D-19, D-21, D-25, D-26 |
| [plastic-labs/honcho](https://github.com/plastic-labs/honcho) | `50e33ff` (2026-11-05), server 3.5.0, TS SDK 2.8.0 | `README.md` (concepts, API table, integrations list, self-hosting, LLM providers, auth); `CLAUDE.md` (deriver, dialectic, dreamer, summarizer, runtime architecture); `sdks/typescript/src/peer.ts`, `session.ts`, `conclusions.ts` (method signatures) | Doc 06 |
| [plastic-labs/dsh-honcho](https://github.com/plastic-labs/dsh-honcho) | `22c6df7` (2026-10-29), v0.1.4 | `ARCHITECTURE.md` (extension points, injection, capture, cursor, redaction, sessions, tools), `cordis.patch.yml`, `package.json` | Doc 06; D-10, D-20 |
| [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) | `8c32a9d` (2026-10-31) | `package.json` (dsh 0.2.1 dependencies), `cordis.patch.yml` (bundle rows, worker preset), `src/executor/dsh.ts:1–60` (worker session per Ticket, retry and background limits), `src/app/store.ts:1–15` (`node:sqlite` store), `src/app/sessions.ts` (preset selection, policy section) | Docs 04, 08, 11; D-15 |

Also checked in this session, after the owner's Q1–Q4 answers:

| What | Result | Used in |
|---|---|---|
| `deepseek-harness/docs/subsystems/subagent.md:60–125, 198, 429–470` | `SubagentStartRequest` fields (`parent`, `prompt`, `agentPreset`, `agentOptions` merged over the parent's options, `outputSchema`, `maxDepth`); caller delivery suppresses parent notices; `ctx.subagents.startActivation` | Doc 06 §6; D-10, D-22 |
| `node:sqlite` in Node 24.22.2 (SQLite 3.53.4) | `CREATE VIRTUAL TABLE … USING fts5(…, tokenize='porter unicode61')` and `bm25()` ranking work | Doc 06 §4–§5; D-24 |
| `Get-Command docker`, `wsl -l -q` | No Docker; WSL present with no distro listed | C-10 |

## 4. Not verified in this session

These claims rely on the prior research or general platform knowledge, and should be checked when
their phase starts:

| Claim | Where | Check in |
|---|---|---|
| OpenClaw heartbeat, standing orders and cron behaviour | Doc 05 §8 (via the Relay spec) | Phase 2 |
| Anthropic autonomous-coding ritual wording | Doc 05 §4 (via the Relay spec, `claude-quickstarts@8ef47d7`) | Phase 4 |
| Slack Socket Mode and `client_msg_id`, IMAP IDLE, DKIM/SPF handling | Doc 03 §9 | Phase 7 |
| Telegram and Discord adapter code (as opposed to Hermes's guides): Bot API long-polling limits, inline-keyboard callbacks, Discord components | Doc 03 §9.1–9.2 | Phase 1 (read `hermes-agent/plugins/platforms/telegram/` and `discord/`) |
| Subagent model inheritance and caller delivery at runtime, on dsh 0.2.2-rc.1 | Doc 06 §6.1, memory test 6 | Phase 3 |
| dsh-honcho inside an agent-preset composition (only if Honcho is ever added) | Doc 06 §11 | Optional |
| Goal resume path for host restarts | Doc 11 §5 item 4 | Phase 2 |
| Research figures (METR, Vending-Bench, memory-hurts study, etc.) | Docs 05–07 via prior research | Authors' own numbers; not reproduced |

## 5. Read on 2026-11-10 for docs 16 and 17

The build itself was the main source. Nothing in the daemon repository was changed.

| What | Read | Used in |
|---|---|---|
| The suite, run once on branch `phase-8` (`pnpm check`, Node 24.22.2) | 76 test files, 466 passed, 4 skipped | Doc 12 build status |
| `C:\deepseek\daemon\PROGRESS.md` | The run summaries, E12, E16 to E20, the deviations and gaps | Doc 16 §1; docs 00, 12 |
| `kernel/src/learner/{capture,consolidate,g1,library,maintain}.ts` | Capture triggers and `/wrong`; replay sources and the nightly work list; the never-capture and danger lists; the library writer and rollback; counters and demotion | Doc 16 §1, §4.4, §5 |
| `packages/learner/src/{capture,prompts}.ts`, `packages/contract/src/learner.ts` | The episode builder, the reflection prompt, the candidate schema (three kinds, `projects` and `taskClasses` scopes) | Doc 16 §5.1 |
| `packages/skill-library/src/provider.ts` | Skills are listed by name and description and loaded on demand; scope by the git root's folder name | Doc 16 §1, §3; doc 17 §2 (G9) |
| `packages/relay/src/ritual.ts` | A leg's start prompt: scope, criteria, notes; nothing about the machine, no memory | Doc 16 §1, §3; doc 06 §7 |
| `hands-daemon/src/exec.ts`, `snapshot.ts` | Checks run under Windows PowerShell by full path, outside dsh's sandbox | Doc 16 §4.1; doc 17 §8.2 (G10) |
| `kernel/src/routines/{routines,compile,timing}.ts` | The routine file schema and the timing kinds as built | Doc 17 §3; doc 05 §8 |
| `kernel/src/policy/changes.ts`, `kernel/src/self-status.ts`, `packages/desk/src/prompt.ts` | The propose, store, Apply pattern for settings; what the Desk says about itself | Doc 16 §2 (GO); doc 17 §4 |
| `kernel/src/panel/state.ts`, `packages/contract/src/policy.ts` | The health list; every Policy setting and default | Doc 17 §7; docs 16 §10, 17 §9 |
| `packages/adapter-telegram/src/index.ts` | `allowed_updates` is `message` and `callback_query` | Doc 16 §5.5 |
| A search of the repository for backup code, a Desk schedule tool and worker memory | None exists | Docs 10 §6, 04 §3, 06 §7–§8 |
| `../debate/SYNTHESIS.md`, `../debate/rounds/R00-skeptic-baseline.md` (W3, W12), `../prior/01-ratchet-loop-self-improvement-spec.md` | The predicted starvation of the learner; proposals P01.1, P01.2, P03.3; the Ratchet rule and its exception for explicit user statements | Doc 16 §1, §2, §14 |

Not verified, to check when built: how each platform delivers reactions (Telegram
`message_reaction`, Discord reaction events, Slack `reaction_added`); that one bot token cannot be
polled by two installs; `VACUUM INTO` through `node:sqlite`; which shell a worker's dsh shell tool
resolves to on each platform; everything about Linux in doc 17 §8 beyond the two files read.

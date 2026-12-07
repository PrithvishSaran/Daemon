# daemon: design docs

> These are the design and research documents daemon was built from, kept as they were written
> while it was being built. They describe the reasoning, the decisions (D-01 onward), the open
> questions and the phase plan. Paths such as `C:\deepseek\daemon` are the original build machine's;
> the `../debate/` notes they mention are not part of this repository. For how each component works
> today, see the [engineering docs](../README.md).

daemon is an always-on, self-improving agent operating system built on top of DeepSeek Harness
(`dsh`). It adds Hermes-style messaging gateways, the superagent's attention discipline, the Relay
architecture for long-running work, a built-in two-level memory (Honcho-style, on the model you
select in dsh), and the Ratchet Loop for self-improvement. It is built as plugins: dsh itself is not
modified. Said as a product, it is a self-improving personal assistant that works as an IT
department for one developer (doc 17 §1).

**Status (2026-11-10):** Phases 0–8 are built in `C:\deepseek\daemon` (branch `phase-8`, 76 test
files, 466 tests); what remains of their exits needs the owner (the list is at the top of
`C:\deepseek\daemon\PROGRESS.md`, the source of truth for the build).
`C:\deepseek\deepseek-harness` has never been edited. On 2026-11-09 these docs were reconciled with
the build: the project name (designed as dsh-os), the deviations V1–V43 and the gaps G1–G10 read as
built, and each changed passage names its V or G number (index below). **Proposed on 2026-11-10 and
not built:** the short loop (doc 16) and the service desk (doc 17), with their requirements,
decisions D-33 to D-42, questions Q23 to Q30 and Phases 9–11 (table "Proposed, not built" below). **Also proposed
on 2026-11-10 and not built:** one brain over many machines (doc 18, the design of Phase 11), with decisions D-43 to
D-50, questions Q31 to Q37, tests S22 to S27 and the gaps G12 to G16. **Proposed on 2026-11-20 and not built:** Reach (doc 19, Phase 12), with decisions D-51 to D-58, questions Q38 to Q43, threat T18, tests S28 to S34 and the gaps G17 to G19. The owner answered the blocking questions Q1–Q4 on 5 Nov 2026.
On 7 Nov 2026 the top four results of an adversarial design debate (`../debate/SYNTHESIS.md`) were
applied: a separate worker principal (D-28, D-29), a burst Desk over the Book (D-30), a model-free
kernel as the sole `os.db` writer started at boot (D-31), and budgets in weekly-% of the allowance
(D-32). The pre-change docs are in `../debate/docs-before-top4/`.
Building follows `12-implementation-plan.md` in `C:\deepseek\daemon`.

## Reconciliation with the build (2026-11-09)

| Id | What changed | Where |
|---|---|---|
| Name | dsh-os → daemon: repo `C:\deepseek\daemon`, home `~/.daemon`, profile `daemon`, hands profile `daemon-hands`, packages `@daemon/*`, `kernel/` | all docs |
| Q5–Q10, Q13, Q16, Q19 | Owner answers | doc 14 |
| V1 | Kernel pipe: default DACL + mutual HMAC key handshake | doc 02 §4, doc 09 §6 |
| V2, V3 | No build step (Node 24 type stripping); `tsc --noEmit` as the lint | doc 12 §0 |
| V4, V5, V7 | Host health = liveness; STOP holds the host down; job-object stop behaviour | doc 10 §2 |
| V8 | Circuit breaker on auth failures only | doc 03 §1, §11 |
| V9 | The kernel reads the credential store file directly | doc 03 §9, doc 11 §1 |
| V10, V13 | Book rules and memory capture run in the kernel at intake | doc 04 §3.1, doc 06 §5 |
| V11 | Quiet hours hold unprompted items only | doc 04 §6 |
| V12 | Kernel commands vs host commands | doc 02 §3, doc 03 §8 |
| V14 | Memory is owner-only | doc 06 §5 |
| V15, V17 | Hands world moved to Phase 2; workers run as the owner until Q16 | doc 12, doc 08 §8 |
| V16 | The kernel checks, stores and applies chat edits; a second message answers Apply | doc 04 §3.2 |
| V18 | The restart ack is a notice, not the request's ack | doc 02 §4, doc 03 §5 |
| V19 | `task` = host-driven rounds in one session | doc 05 §1, doc 11 §5 |
| V20 | One catch-up line per routine per wake | doc 05 §8 |
| V21 | Panel v0 is a loopback page over kernel RPC | doc 10 §4, doc 11 §5 |
| V22 | Level 1 without a live Desk runs on the last metered Desk model | doc 06 §6.1 |
| V23 | The baton is kernel records; the worktree holds the work | doc 02 §3, doc 05 §2, doc 08 §3, §8 |
| V24 | A host kill ends the leg `interrupted`; the campaign resumes from the baton | doc 02 §5.4, doc 05 §5, §13 |
| V25 | The checker is a hands-world role; re-runs through the hands daemon's `exec` | doc 02 §3, doc 05 §6 |
| V26 | What `os-reviewer` grants; routines' `approve` list | doc 05 §7, §8 |
| V27 | A leg picks the first task without evidence | doc 05 §4 |
| V28 | Gate row 12: routines make no Trigger; the clock opens their Tickets | doc 04 §2 |
| V29 | Evals; a candidate no rule covers is closed by code; rule Tickets have no ack | doc 04 §4 |
| V30 | Only a rules change discards Evals; rule Ticket revalidation | doc 04 §5 |
| V31 | Capture: kernel-queued triggers, `/wrong`, episodes from kernel records plus session logs | doc 07 §4 |
| V32 | Learning is opt-in (`learner.enabled`) | doc 07 §6 |
| V33 | Replays are hands-world ACP children with the candidate as a project skill; no os.db copy | doc 07 §6 |
| V34 | Consolidate as built: gates by noise threshold, narrowing once, staging order | doc 07 §6 |
| V35 | Skill library provider: published copy for workers, snapshot per session, task class by env | doc 07 §7 |
| V36 | Drift monitor as built (retention runs in Consolidate, alarms in digest and panel); no memory A/B yet | doc 07 §9 |
| V37, V38, V39 | Email sender auth and hand-written IMAP/SMTP; GitHub as a kernel webhook receiver; the panel chat as the Web UI adapter | doc 03 §9 |
| V40 | Evolve scaffolding only, behind a data gate in code | doc 07 §10, doc 12 Phase 8 |
| V41 | Owner folders attach to a Ticket as an isolated clone or copy; named session folders | doc 05 §2, doc 08 §8 |
| V42 | An attached folder can be worked in directly; the owner is asked which mode | doc 05 §2, doc 09 §5 |
| V43 | Evolve completed (search loop, G6, rollout serving, harness branches); G5 on gains; the owner's Desk reads its own state and changes Policy only by an Apply press | doc 07 §10, doc 12 Phase 8 |
| V44 | House rules in their own tables (`house_rules`, `rule_events`, `rule_marks`) with per-rule lineage, not `form: rule` rows of the skill library; "Replaces" by word overlap | doc 16 §5, doc 08 |
| V45 | A reaction is a kernel command `reaction` on an ordinary Envelope, like a button press; only the panel chat sends it so far | doc 03, doc 16 §5.5 |
| V46 | The site probe (layout, declared commands) runs in the kernel by reading files; only the tools probe runs in the hands world; limit classes are machine facts | doc 16 §4 |
| V47 | Watch probes in the hands world use a new hands-daemon `watch` op in the site's own folder, with no egress proxy | doc 17 §3.2 |
| V48 | A week with no activity is stored and not reported; the starter pack is one card (Turn on / Not now) | doc 17 §5, §6 |
| V54 | Starter `ci`, `cert`, `up` offered from what the site declares (origin remote, `homepage`/`CNAME`/`fly.toml`); `suite`, `ci`, `deps` carry their `then` routine at `maxPerWeek: 1`; the card lists watches only, cut to the result cap | doc 17 §5 |
| V55 | `github-checks` combines commit statuses and Actions check runs; checks still running are `unknown` | doc 17 §3.2 |
| V56 | Self-watches `host` (restarts in 24 h over `watches.hostRestartsPerDay`, or the supervisor gave up), `quota-health` (learner failed, or no scale inside the conservative window), `boot-audit` (the kernel runs the audit every 6 h; "not installed" and "not designed" are not failures) | doc 17 §7 |
| V57 | A failing gate handler is recorded and told once, never stops an adapter or the boot; the gateway starts after the kernel is wired | doc 03 §7 |
| G1 | Desktop tools are read-only against a boot-started kernel | doc 02 §4, doc 09 §6 |
| G2 | Pushes refused by credentials; by the proxy only for plain HTTP | doc 09 §6, doc 14 Q22 |
| G3, G5 | Attention 3 only in Phase 5; memory test 8 in Phase 6 | doc 12 |
| G4 | A budget stops within one model step of its cap | doc 05 §10 |
| G6 | 2 s host heartbeat; restart ack in about 7 s | doc 02 §4, doc 03 §5, doc 10 §2 |
| G7 | `baton_run` for checks dsh's sandbox refuses | doc 05 §4, §6, doc 09 §6, doc 11 §5 |
| G8 | `task` → `campaign` upgrade; the panel's Ticket timeline | doc 05 §1, doc 10 §4 |
| G9 | Background Tickets have no project identity for skill scopes. *Closed 2026-11-10:* sites, `DAEMON_SITE` and site-scoped house rules (Phases 9–10) | doc 07 §7 |
| G11 | dsh's session log records no shell exit code, so `observed` command facts use a failure-marker check on the output (found 2026-11-10 building Phase 9) | doc 16 §4.1 |
| G10 | Contract checks are Windows-only as built: the hands daemon's `exec` starts Windows PowerShell by full path (found 2026-11-10 by reading the code) | doc 17 §8.2 |
| G12 | The machine site has no install id as built (one row named `machine`), though doc 17 §2 says it has (found 2026-11-10 designing doc 18) | doc 17 §2, doc 18 §2.2 |
| G13 | A backup bundle mixes state that should travel with install-local files (`os.yaml`'s install id, `gateway.yaml`), and no code restores one | doc 18 §6.3 |
| G14 | Hands command lines and site paths are composed for the composing process's platform, which is wrong for a site on another system | doc 18 §4.5 |
| G15 | Not checked: git's ownership check for the worker principal in owner-owned folders after the Q16 install; it would also affect local installs | doc 18 §4.7 |
| G16 | After the Q16 install a `deps` watch cannot reach the registry: V47 runs watch probes without the egress proxy | doc 18 §4.5 |
| G17 | A hosted brain has no live answer for doc 18 §3's two losses (Desk file tools, `propose_edit` on laptop folders) (found 2026-11-20 designing doc 19) | doc 19 §2 |
| G18 | Writes as `dsh-hands` in owner folders (ownership, ACL inheritance, `ReplaceFileW`) are exercised only by direct-mode Tickets, never measured | doc 19 §10 |
| G19 | Nothing in the hands root is tamper-proof against a process of `dsh-hands` | doc 19 §10, §11 |
| — | Workers get no memory: the card and pinned facts at leg start and `memory_search` for workers were designed and never built (found 2026-11-10) | doc 06 §7–§8, doc 16 §3 |
| — | No backup existed: doc 10 §6 was never built (found 2026-11-10). *Closed:* the kernel backup job (Phase 10, D-42) | doc 10 §6, doc 17 §7 |

## Proposed, not built (2026-11-10)

Written after reading the build and its live evidence. The reason is in doc 16 §1: the learner
works and is starved, so nothing learned today reaches tomorrow's session.

| What | In one line | Where |
|---|---|---|
| The gate fits the evidence | Three lanes: what code measured, what the owner approved, what replays prove (D-33) | doc 16 §2 |
| The brief | Rules and facts are pushed into every fresh session; procedures stay pulled (D-35) | doc 16 §3 |
| Field notes | Typed, code-measured, expiring facts about each machine and repository; no model call (D-34) | doc 16 §4 |
| House rules | An owner correction becomes a rule in minutes: a card with the exact text, Keep, then probation (D-36) | doc 16 §5 |
| Standing answers | A question answered the same way three times offers "Always" (D-37) | doc 16 §6 |
| Friction log and self-work | Weekly counts of where daemon rubs; one press drafts a fix on a branch under its own suite (D-41) | doc 16 §7 |
| Scorecard | Weekly numbers from existing records, with counts, no model call | doc 16 §8 |
| Sites and adoption | Machines and repositories as the unit facts, rules, watches and work are scoped to (D-38) | doc 17 §2 |
| Watches and incidents | Checks run by code that speak only when something breaks or recovers; zero quota while healthy (D-39) | doc 17 §3 |
| Routines and watches from chat | The Desk proposes the file; only the owner's Apply creates it (D-40) | doc 17 §4 |
| Self-care | Self-watches, and backups as a kernel job (D-42) | doc 17 §7 |
| One brain, many machines | One brain per deployment (the VPS when hosted, the laptop when local-only); the other machine lends its hands over a link it dials out on; a Ticket for a sleeping laptop waits as `site-offline`; the brain moves by a sealed bundle and an epoch; the Linux worker principal (D-43 to D-50) | doc 18; doc 17 §8, Q29 |
| Reach *(proposed)* | A hosted brain's app and Desk read, edit and run shell commands live in folders the owner lends from a linked PC; three switches all default off (brain `install.yaml`, site `install.yaml`, per folder), absent on a self-hosted install; runs as `dsh-hands`; journal, undo and a site-side audit (D-51 to D-58) | doc 19 |

## Reading order

| # | Doc | Read it for |
|---|---|---|
| 01 | [Requirements](01-requirements.md) | Goals, non-goals, constraints, targets |
| 02 | [Architecture](02-architecture.md) | **Start here for the design**: principles, layers, process topology, main flows, state |
| 03 | [Gateway](03-gateway.md) | Platform adapters, identity and pairing, durable intake and outbox, chat approvals, commands |
| 04 | [Attention and routing](04-attention-and-routing.md) | Gate table, Desk vs Router lanes, Tickets and Mandates, reply discipline |
| 05 | [Relay runtime](05-relay-runtime.md) | Ticket classes, baton, leg ritual, watchdog, checker, budgets, routines |
| 06 | [Memory](06-memory.md) | Memory tiers; Level 0 (no LLM, FTS5) and Level 1 (same-model subagents); trust filter; Honcho as an option |
| 07 | [Self-improvement](07-self-improvement.md) | Ratchet loops on dsh, gates G1–G7, skill library, ledger, drift |
| 08 | [Data model](08-data-model.md) | Ids, entities, storage (`os.db`), events, on-disk layout |
| 09 | [Security and trust](09-security-and-trust.md) | Trust ladder, threat model, sandbox limits, security test suite |
| 10 | [Operations](10-operations.md) | Install, supervisor, panel, kill switch, backups, runbooks |
| 11 | [dsh integration map](11-dsh-integration-map.md) | Every component → the dsh seam it uses; friction points |
| 12 | [Implementation plan](12-implementation-plan.md) | Phases 0–8, exit tests, milestones, risks |
| 13 | [Decisions](13-decisions.md) | Decision log with the alternatives considered |
| 15 | [Sources](15-sources.md) | Everything read: dsh files, prior research, cloned repos and commits |
| 16 | [The short loop](16-short-loop.md) | **Proposed.** Learning within minutes and days: the brief, field notes, house rules on trial, standing answers, the friction log, the scorecard |
| 17 | [The service desk](17-service-desk.md) | **Proposed.** daemon as an IT department for one developer: sites, watches and incidents, asking from chat, self-care, more than one machine |
| 18 | [One brain, many machines](18-one-brain-many-machines.md) | **Proposed.** The design of Phase 11: the deployment model for "dual", remote hands, the `site-offline` stage, moving the brain, the Linux worker principal |
| 19 | [Reach](19-reach.md) | **Proposed 2026-11-20, not built.** Live file and shell access from the hosted brain to folders the owner lends on their PC: switches, per-folder levels, the `reach-*` hands ops, shell, journal and undo, audit, T18 and S28–S34, Phase 12 |

A coding agent picking this up reads `../IMPLEMENT-PROMPT.md` first. Where a section has an
"As built" paragraph, that paragraph overrides the text above it.

## The design in one paragraph

Messages from Telegram and Discord first, then other chat apps, email and GitHub, enter a
**gateway** in a model-free **kernel** that stores and de-duplicates them, maps each account to a
Person, and is the only writer of state. A **deterministic gate** routes explicit requests from
trusted people to a **Desk** session that lasts one conversation burst, with a **Book** of open
commitments carrying continuity between bursts (Hermes-style conversation). Ambient events go to a
**Router** that judges them against owner rules in observe mode by default. Real work becomes a
**Ticket** with an immutable **Mandate**. Long Tickets run as a **relay** of fresh worker sessions
passing a baton of files, judged by a separate **checker**, watched by a **watchdog** and capped by
**budgets** measured in weekly-% of the subscription allowance. Every worker runs as a separate
Windows account with no credentials and no write access to state. **Memory** remembers people
without needing its own LLM: Level 0 is pure SQLite
full-text search, and Level 1 runs Honcho-style fact extraction as subagents on the same model you
select. What it returns is treated as data. The **learner**
turns experience into candidate skills and admits only those that paired replays prove. A
supervisor outside the agent's reach keeps it all running, and every outbound message has a
purpose, a word cap and a severity.

Proposed on top of that (docs 16 and 17): every fresh session starts with a **brief** of facts code
measured about the machine and the repository and of short **house rules** the owner approved word
for word, so a correction made in the morning shapes the afternoon's work; and **watches**, checks
run by code that cost nothing while all is well and open one **incident** when something breaks,
make daemon an IT department for one developer and not only an assistant that waits to be asked.

## Glossary (daemon terms)

| Term | Meaning |
|---|---|
| Person | A human (or bot) known to daemon, owning accounts on several platforms |
| Thread | One conversation: a DM, group, channel thread, email thread or repo issue |
| Envelope | Normalized inbound event from any platform |
| Trigger | A stored Envelope waiting for the gate |
| Desk | The conversational dsh session for one burst on a Thread (one per Person in shared group channels); rotates after 30 min idle |
| Book | Open commitments in both directions and decisions, with exact quotes; continuity across Desk bursts |
| Kernel | The model-free process that is the only `os.db` writer; owns adapters, intake, outbox, gate, clock |
| Hands world | Where worker legs run: as the `dsh-hands` account, no credentials, egress only through the kernel proxy |
| Weekly-% | The budget unit: share of the weekly subscription allowance, from published per-model credits |
| Router | The single dsh session that judges inferred candidates |
| Ticket | A unit of work; class `quick`, `task` or `campaign` |
| Mandate | Immutable record of why a Ticket is allowed |
| Leg | One fresh worker session in a campaign |
| Baton | The files a leg starts from and hands on |
| Checker | The separate session that decides whether work counts |
| Routine | An owner-authored standing order run on a schedule |
| Candidate | A proposed lesson waiting for the replay gate |
| Policy | Versioned rules, caps, routes and timers |
| Site *(proposed)* | A place work happens: this machine, or a repository folder the owner attached or adopted |
| Field note *(proposed)* | A typed fact about a site that code measured (a tool, a command, a limit), with an expiry |
| Brief *(proposed)* | What code tells every fresh worker session at its start: the site sheet and the house rules in scope. Nothing from the owner's memory |
| House rule *(proposed)* | One short rule the owner approved in its exact wording; on trial until live use promotes it |
| Standing answer *(proposed)* | An answer the owner chose to give "always" for one exactly keyed question |
| Watch *(proposed)* | A check run by code on a schedule that speaks only when its state changes |
| Incident *(proposed)* | The time a watch spent failing, opened and closed by the probe |
| Scorecard *(proposed)* | Weekly numbers about daemon's own work, computed from stored records |
| Deployment *(proposed)* | One brain and the sites that work for it, with a deployment id and an epoch (doc 18) |
| Brain *(proposed)* | The one install of a deployment that runs the kernel and the host and owns its state |
| Site install *(proposed)* | An install that runs only the hands daemon and a site link, and works for a brain elsewhere |
| Epoch *(proposed)* | How many times a deployment's state has changed machines; sites and brains compare it so two kernels never both act |

dsh terms (session, turn, step, preset, seam, scope) keep their meaning from
`deepseek-harness/docs/glossary.md`.

## Inputs this design is built from

- `../prior/` holds the three research designs and their specs (Ratchet Loop, Superagent Attention,
  Relay) plus their documentation.
- dsh source and docs at `C:\deepseek\deepseek-harness` (commit `fcc0ad4`), read-only.
- Cloned sources under `../sources/` (see `15-sources.md`).

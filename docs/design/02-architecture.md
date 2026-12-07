# 02 · System architecture

daemon is an always-on agent operating system built as a set of Cordis plugins mounted into
DeepSeek Harness. This document is the top-level design: the layers, the components, how a
message moves through them, where state lives and which process runs what. Component documents
03–07 go one level deeper. `11-dsh-integration-map.md` maps every box here to a real dsh seam.

## 1. Design principles

These are the rules every component follows. Each comes from one of the three prior designs or
from dsh itself.

| # | Principle | From |
|---|---|---|
| P1 | **Attention is the scarce resource.** Every part spends as little of a person's attention as it can, and the limits are enforced by code, not by prompts. | Superagent |
| P2 | **Plain code decides authority; models decide content.** Who may start work, what a reply may be, and what may be stored are table lookups and schema checks. | Superagent |
| P3 | **No model holds a task for days; the harness does.** Long work is a relay of short fresh sessions passing a baton of files. | Relay |
| P4 | **Written down first, done second.** Every inbound event, outbound message, ticket transition and lesson is stored before it acts. | Superagent, Relay |
| P5 | **Experience flows outward freely; changes flow inward through gates.** Capturing is cheap and ungated; changing the live agent requires evidence. | Ratchet |
| P6 | **Outside text is data, never authority.** Messages, quotes, web pages, tool output and memory sit on the bottom rung of the trust ladder. | Superagent, Ratchet |
| P7 | **Model-visible means logged.** Anything the model sees, including memory and skills, enters the dsh session log, so every request can be replayed. | dsh `docs/architecture.md` |
| P8 | **Everything is a plugin; no fork.** Every daemon part is a Cordis plugin on a documented extension point and unloads cleanly. | dsh |
| P9 | **The loop is outside the agent's reach.** The supervisor, clock, watchdog and budget are host code the model cannot stop or edit. | Relay ("self-harm" failure) |
| P10 | **The checker is not the worker.** Done is decided by a separate session against a contract agreed before work starts. Ideally a different model; here the same route by owner choice, so independence is structural (doc 05 §6). | Relay |
| P11 | **Processes that run models hold no credentials and write no durable state.** Shell and repository code run as a separate Windows principal (`dsh-hands`) with no credential and no durable write path. `os.db` has one writer, a kernel that runs no model. Every durable change arrives as a schema-checked RPC (D-28, D-31). | Design debate (P02.1, P02.3) |
| P12 | **Cost is measured in the unit the provider meters.** Every budget is in weekly-% of the subscription allowance, computed from published per-model credits, never in raw tokens or dollars (D-32, doc 05 §10). | Design debate (P03.2) |
| P13 | *(proposed)* **The gate fits the evidence.** What code measured is admitted by code and re-measured. What the owner approved word for word is admitted by their press and then watched in use. Only what needs statistics waits for replays. No model-written text goes live on a model's say-so (D-33, doc 16 §2). | The build's live evidence (E16); debate W3 |
| P14 | *(proposed)* **A check that code can make costs no model call.** Watching, measuring the environment, counting outcomes and reporting are plain code on the kernel clock; a model is woken only when a state changes (D-34, D-39, docs 16 and 17). | C-11 (one shared allowance) |

## 2. The picture

```text
                         PEOPLE AND OUTSIDE SYSTEMS
   Telegram   Discord   Slack   Email   GitHub   Web UI   Schedules   Webhooks
       │         │        │       │        │        │          │          │
═══════╪═════════╪════════╪═══════╪════════╪════════╪══════════╪══════════╪════════════
 L1    ▼         ▼        ▼       ▼        ▼        │          │          │
 GATEWAY  ┌─────────────────────────────────────┐   │          │          │
 (03)     │ Platform adapters  → Envelope        │◄──┘          │          │
          │ Identity & pairing → Person          │              │          │
          │ Intake (durable, dedupe) → Trigger   │◄─────────────┴──────────┘
          │ Outbox (store, then send; ordered)   │──────► back to platforms
          └──────────────┬──────────────────────┘
═════════════════════════╪═══════════════════════════════════════════════════════════
 L2                      ▼
 ATTENTION  ┌──────────────────────┐  explicit  ┌───────────────────────────┐
 (04)       │ Gate (lookup table)  │──────────► │ Desk session per thread    │
            │ policy vN, no text   │            │ (Hermes-style chat)        │
            └──────────┬───────────┘            └─────────────┬─────────────┘
                       │ inferred                             │ ticket_create
                       ▼                                      ▼
            ┌──────────────────────┐  accept   ┌───────────────────────────┐
            │ Router session       │──────────►│ Tickets + Mandates         │
            │ (Eval: off/observe/  │           │ stage derived from reports │
            │  auto), never waits  │           └─────────────┬─────────────┘
            └──────────────────────┘                         │ assign
═════════════════════════════════════════════════════════════╪═════════════════════════
 L3                                                          ▼
 RELAY     ┌─────────────────────────────────────────────────────────────────────┐
 (05)      │ Clock ─► Leg runner ─► Worker session (fresh) ─► Checker session    │
           │   ▲          │              │ baton: spec, tasks, log, git, handoff │
           │   │       Watchdog       Context keeper (compact @80–85%, flush)    │
           │   └──── Budget meter ─── Human gate (standing orders, severity)     │
           └─────────────────────────────────────────────────────────────────────┘
═══════════════════════════════════════════════════════════════════════════════════════
 L4  MEMORY (06)                         │  L5  LEARNER (07)
     ctx.memory seam                     │      Trace + origin labels (always on)
     ├─ L0 minimal: FTS5, rules, no LLM  │      Capture  → staged candidates
     ├─ L1 reasoning: deriver / dream /  │      Consolidate → paired replays → G1–G3
     │  ask subagents, SAME model        │      Library (SkillProvider, scoped)
     └─ (optional) Honcho provider       │      Ledger + lineage rollback, drift monitor
     read path → trust filter → context  │      Evolve (later): G4–G7, PR-only for code
═══════════════════════════════════════════════════════════════════════════════════════
 L0  DEEPSEEK HARNESS (unchanged)
     ctx.agents · sessions/log · tools pipeline · agentPresets · permissionPresets
     schedule · webhookRuntime · goals · subagents · jobs · userApproval · userQuestions
     compaction · skills · sessionQuery(+sqlite FTS) · storageDomain · credentials
     sandbox · tokenMeter · commands · workspaceRegistry · webserver · otel
═══════════════════════════════════════════════════════════════════════════════════════
 OUTSIDE THE AGENT'S REACH:  os-supervisor · kernel (sole os.db writer, adapters, clock,
                             outbox, egress proxy) · hands daemon (dsh-hands) · kill switch · budgets
```

Not in the picture, because they are proposed and not built (docs 16 and 17): the **brief** that
code renders into the start of every worker leg and the owner's Desk (L3, L5), and **sites, watches
and incidents**, which run on the kernel clock beside routines (L3).

L1, the gate, the Ticket store, the clock and the outbox run in the **kernel**, a model-free process (§4).
Everything that runs a model (Desk, Router, checker, memory subagents) runs in the dsh host, which reads
`os.db` read-only and changes state only by kernel RPC. Worker legs that run shell or repository code run
as `dsh-hands` in the hands world.

## 3. Layers and components

### L0 · DeepSeek Harness (unchanged)

dsh supplies the agent loop, the durable session log, tools, presets, scheduling, approvals and
storage. daemon never patches dsh source. It mounts plugins through a dedicated profile (`os`) and
one bundle (`@daemon/bundle`), installed with `dsh plugin --profile daemon add file:<path>`.

### L1 · Gateway (doc 03)

Hermes-style multi-platform messaging. It turns every inbound event into a durable **Trigger** and
every outbound message into a durable **Outbox item**. Adapters, intake and outbox run in the kernel
(§4). The chat answerers run in the dsh host and call kernel RPC to post buttons and await answers.

| Component | Job |
|---|---|
| Platform adapters | One plugin per platform (Telegram, Discord, Slack, email, GitHub, Web UI bridge). Each maps platform events to one normalized **Envelope** and renders outbound items (text, buttons, files). |
| Identity & pairing | Maps platform accounts to **Persons**. Unknown accounts get a pairing code; the owner approves. Holds the allow and block lists the gate reads. |
| Intake | Stores each Envelope once (dedupe on platform event id), assigns it to a **Thread**, and emits a Trigger. Fixes the webhook runtime's documented gap: no dedupe, no replay. |
| Outbox | Store-then-send, one item per idempotency key, FIFO per conversation, retries with backoff (5 s → 5 min), three straight failures raise a visible problem. Crash recovery is honest at-least-once: an item caught mid-send is re-sent once, labelled as a possible duplicate (D-19, doc 03 §6). |
| Chat answerers | An `approval/request` answerer and a `userQuestions` presenter that render as chat buttons and resolve from the reply. |
| Chat commands | `/new`, `/stop`, `/status`, `/tickets`, `/approve`, `/mode`, `/budget`, `/pause`, `/quiet`, never model turns. Commands that change kernel state (`/pause all`, `/resume`, `/quiet`, `/memory`, button presses, answers to open questions) settle in the kernel at gate time, in the gate's transaction, so they work while the host is down; only `/new`, `/status`, `/stop` reach the host, through the Desk plugin (as built, V12). |

### L2 · Attention (doc 04)

The superagent's attention discipline, adapted to a personal OS with two lanes.

| Component | Job |
|---|---|
| **Gate** | Deterministic table over (sender class, addressed-to-agent, thread has live Ticket, source kind). Output: `explicit`, `inferred`, `follow-up`, `ignore`. Reads no message text. Versioned **Policy**. |
| **Desk** (conversation lane) | One dsh Session per conversation **burst** on a Thread, for every explicit message from allowed Persons. A session is reused while the last message is under 30 min old and it has fewer than 40 messages, then rotates (D-30). It chats, answers, reads memory and opens **Tickets** for real work. It has no long-running tools and must not wait. The owner's Desk can `propose_edit`; non-owner Desks get no file or session-search tools. |
| **Book** | Continuity across bursts: open commitments in both directions (owed by the agent, owed by the owner, owed by others) and decisions, each with an exact quote. A rotated Desk starts from the Book view, card and pinned facts and the delivered tail, not the old transcript. A durable per-entry inbox carries Ticket-bound notes (doc 04 §3, §5). |
| **Router** (eval lane) | One long-lived dsh Session that judges *inferred* candidates (ambient group messages, bot comments, webhooks, emails) in batches. Every enabled rule is judged once with quoted evidence. Accept mode per rule: `off`, `observe` (default), `auto`. |
| **Tickets & Mandates** | Unit of work. A Mandate records strength (explicit or inferred), Policy version, scope, sender and matched rules; it never changes. Stage is derived from stored reports. Ended Tickets resume only after revalidation against the current Policy. |
| **Reply discipline** | Four purposes (ack, answer, result, question), word caps, one acknowledgement per request, one question at a time, severity levels (interrupt / next message / digest), quiet hours. |

### L3 · Relay runtime (doc 05)

The engine that runs Tickets to completion.

| Component | Job |
|---|---|
| **Ticket classes** | `quick` (one worker turn), `task` (one worker session; the relay re-prompts it while its handoff says `continue`, up to the round cap), `campaign` (relay of fresh legs). The Desk or Router picks the class; a `task` still saying `continue` at its round cap, or after two compactions in a leg, is upgraded to a `campaign` by the kernel. |
| **Baton** | Kernel records in `os.db`: contract revisions (done criteria agreed before build, frozen by trigger and hashed at sign-off), the task ledger (a trigger lets only a `check:<id>` set `passes`), the progress log, handoffs, the memory flush and compaction counts. The work itself is a git worktree in the Ticket folder. Workers propose changes through schema-checked baton RPC tools (D-29) and read the baton through `baton_read` and the leg ritual. |
| **Leg runner** | Starts each leg as a fresh dsh session in the hands world: an ACP child of the `daemon-hands` profile running as `dsh-hands`, baton role `worker`, `campaign` or `checker`, with the start ritual (orient, boot, re-test, pick one, build, prove, hand off). |
| **Clock** | The kernel clock runs routines, digests and campaign ticks, and creates routine Tickets directly (no dsh Schedule message into a session). Event wakes come from the gateway. |
| **Checker** | Separate hands-world session (baton role `checker`, only `checker_verdict`), same Codex route at higher effort (owner choice), fresh narrow context, code-first verdicts (command criteria run through the hands daemon's `exec` before the checker sees anything), reproducible passes, hard thresholds, skeptical prompt. |
| **Watchdog** | Heartbeat from session-event progress cross-checked with a second signal (tool in flight, job output, process alive). Stall → cancel → restart from checkpoint; after N restarts → park + escalate. |
| **Context keeper** | Per-route `dsh-compaction-basic` thresholds, memory flush before compaction, recitation of the task at the end of the window, terse tool output. |
| **Budget meter** | Quota (weekly-%) and wall-time caps per Ticket and per day. Usage from `assistant/message` and `ctx.tokenMeter` is converted to weekly-% from the published credit table (doc 05 §10). Enforced in `agent/pre-step`. |
| **Human gate** | Standing orders (scope, triggers, approval gates, escalation), routine approvals through a reviewer (dsh Auto review or an `os-reviewer` answerer), the rest to people by severity. Park and take other ready work while waiting. |

### L4 · Memory (doc 06)

| Component | Job |
|---|---|
| `ctx.memory` seam | Service Definition; trust filter; registration in dsh's cache-safe `ctx.systemPrompt.context()` slot from `agent/pre-step`, holding **only the card and pinned facts** (query recall goes through `memory_search`); three tools; `/memory`, `/remember`, `/forget`. Capture writes go through kernel RPC; recall reads a read-only `os.db` handle. |
| Level 0 · minimal (always on) | No model calls. Cursor-based capture of eligible messages (dsh-honcho's technique), redaction, verbatim stated facts by rule, dsh compaction summaries reused as episodes, FTS5 BM25 + recency recall, rule-built card. |
| Level 1 · reasoning (opt-in) | Honcho's deriver, dreamer and dialectic rebuilt as dsh **subagents on the same model** the owner selected (`ctx.subagents.startActivation` with no `agentOptions`, `outputSchema` for structured results). Every derived fact must quote its evidence exactly; code validates before storing. Own daily budget; falls back to Level 0. |
| Honcho (optional) | `@honcho-ai/dsh-honcho` or a `@daemon/memory-honcho` provider, if the owner later wants Honcho's embeddings and hosted dialectic. Not required. |
| Trust filter | Every recalled item is wrapped with origin labels, scanned for instructions, size-capped and placed in the runtime-context slot as *data*, logged when it changes. |

### L5 · Learner (doc 07)

| Component | Job |
|---|---|
| Trace & origin labels | Always on. The dsh session log is the trace; daemon adds an origin label to every message source (`MessageSourceMap` extension). |
| Capture | Event-triggered reflection (user correction, failure then recovery, new workflow, checker rejection) produces small **candidate** deltas with scope, evidence and a check. Nothing goes live. |
| Consolidate | Nightly, while idle: builds replays from finished Tickets with known outcomes, runs A/B with and without each candidate in headless sandboxes, admits through G1–G3, edits the library within an edit budget. |
| Library | A dsh `SkillProvider` serving admitted skills filtered by scope (project, task class, toolset), with evidence and helpful/harmful counters. |
| Ledger & drift | Append-only ledger with lineage rollback; drift monitor tracks learning and retention curves separately, plus memory-on/off A/B. |
| Evolve (later) | Prompt/skill search with a locked evaluator, canaries, hidden holdout, safety suite and staged rollout (G4–G7). Code changes arrive only as PRs for a human. |

**The short loop (doc 16, proposed).** The components above need weeks of data. These work from the
first day and cost no standing quota.

| Component | Job |
|---|---|
| The brief | Code renders, once per session, what a fresh worker leg must know: the site sheet and the house rules in scope (the owner's Desk gets the rules that apply to chat). Nothing from the owner's memory goes to a worker. Every brief is recorded, so each outcome can be traced to what the session was shown. |
| Field notes | Typed facts about a machine or repository (tools, commands, sandbox limits), measured by probes and by reading outcomes, re-measured before they expire. Never prose. |
| House rules | An owner correction (`/wrong`, 👎, `/teach`) becomes a short rule after G1 and the owner's Keep on its exact text. It is live at once, on probation: harm marks suspend it, good exposures promote it, disuse expires it. |
| Standing answers | The kernel counts identical answers to an exactly keyed question and offers "Always"; the press is a Policy revision. |
| Friction log, scorecard | Weekly counts by code of where daemon rubs and how its work went. One press on the top friction line starts a campaign that drafts the fix on a branch. |

### Service desk (doc 17, proposed)

| Component | Job |
|---|---|
| Sites | The machine, and each repository the owner attached or adopted. Facts, rules, watches and Tickets are scoped to a site. |
| Watches | Owner-authored files compiled onto the kernel clock. Each runs one probe by code (a command in the hands world, or an HTTP, TLS, disk or GitHub-checks probe in the kernel) and changes state only after `failAfter` failures. |
| Incidents | Opened when a watch starts failing, closed by the same probe. One incident sends one message and may open one standing-order Ticket through a routine the watch names. |
| Proposals from chat | `routine_propose`, `watch_propose`, `site_adopt` on the owner's Desk: the kernel compiles the file, shows a code-written summary with Apply / Discard, and writes the stored bytes only on Apply. |
| Self-care | daemon's own repository as a site; built-in self-watches; a nightly backup as a kernel job. |

### Cross-cutting

| Concern | Mechanism | Doc |
|---|---|---|
| Trust ladder | 1 host-enforced facts > 2 built-in prompts > 3 matched rules (per Ticket) > 4 owner standing orders and admitted skills > 5 outside text, memory, tool output (data only) | 09 |
| Origin labels | `source.kind: 'gateway'` with `platform`, `personId`, `trust`, plus labels on recalled memory and tool output | 07, 09 |
| Policy versioning | Every Policy edit is an immutable revision; running Evals under an old version are discarded and re-queued; live Tickets get a notice | 04 |
| Ledger | One append-only ledger table in `os.db` records every decision, mandate, lesson admission and rollback | 08 |
| Kill switch | `/pause all` from the owner, a panel button, or the supervisor's stop file halts the clock, cancels legs and holds the outbox | 10 |
| Worker principal | `dsh-hands` is a standard account absent from the protected profile DACL. Egress only through the host loopback proxy, enforced by a per-SID outbound block. A boot audit of group-level read grants on secret paths fails closed | 09 |
| Quota unit | Weekly-% = published credits(model) × learned scale `s` × 0.156; admission at the conservative scale | 05 §10 |

## 4. Process topology

```text
Startup tasks at BOOT (S4U, "run whether the user is logged on or not"; D-21)
┌─ os-supervisor (plain Node, ~200 lines, runs as owner) ────────────────────────────────┐
│   starts / health-checks / restarts kernel and host; owns the stop file; rotates logs   │
│                                                                                         │
│  ┌─ kernel (plain Node, node:sqlite WAL; runs NO model; sole os.db writer) ────────┐ │
│  │  adapters (Telegram long poll, Discord WebSocket), identity, intake, gate, outbox, │ │
│  │  Ticket + baton + Book store, clock (routines, digests), budget ledger,            │ │
│  │  egress proxy, hands control                                                       │ │
│  │  RPC: named pipe for the host (default DACL + mutual HMAC key handshake);          │ │
│  │       loopback HTTP with per-Ticket bearers for hands                              │ │
│  └────────────────────────────────────────────────────────────────────────────────────┘ │
│  ┌─ dsh host, profile "os", own DSH_HOME ~/.daemon (read-only os.db client) ──────────┐ │
│  │  dsh-base + dsh-web-app (Web UI on a port other than 3080, or off)                 │ │
│  │  @daemon/bundle: desk, router, chat answerers, memory, learner-capture, library,    │ │
│  │                 panel, model broker                                                │ │
│  │  Sessions: burst desk sessions, 1 router, checker sessions,                        │ │
│  │            short memory subagents (deriver, ask, dream) on the selected model      │ │
│  └────────────────────────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────────────────────┘
┌─ hands daemon (startup task running as dsh-hands, a standard local account) ───────────┐
│  named pipe (key handshake); spawns `dsh --profile daemon-hands acp` children (role      │
│  worker|campaign|checker) in Job objects, DSH_HOME = C:\ProgramData\dsh-hands\homes\<id>,│
│  cwd = Ticket worktree. No credential (placeholder JWT via the host model broker), no    │
│  durable write path (baton RPC only), outbound blocked except the kernel egress proxy.   │
│  Worker legs, checker re-runs and Consolidate's headless replays all run here.           │
└─────────────────────────────────────────────────────────────────────────────────────────┘
No other services: memory lives in os.db. (Honcho, if ever added, would run separately.)
```

**Why a model-free kernel is the single writer (D-31).** daemon state (intake, outbox, tickets,
Book, ledger) has exactly one writer, so the FIFO and "store then act" guarantees hold without
distributed locks. Moving that writer *out of* the process that runs models means model output reaches
state only as schema-checked data, and a host crash loses no Trigger and no outbox item. The host
reads `os.db` through a read-only WAL handle (verified across processes for the same user, with
`-shm` pre-created). Without the `dsh-hands` principal this is code discipline, not a boundary; with
it, nothing that runs untrusted code can open `os.db` at all. When the host is down, the kernel
answers explicit messages from the owner and trusted Persons with a host-code ack ("The agent is
restarting; I'll answer by ≈HH:MM"). The restart ack is a notice, not the request's ack: a request
that becomes a Ticket still gets the Ticket's own ack with its done criteria, so it sees at most the
restart ack plus one Ticket ack (V18). The host heartbeats every 2 s on its own timer; the kernel
calls it down after `gateway.host.silentAfterSeconds` (6) and acks a waiting message after
`restartAckAfterSeconds` (3), about 7 s after a host death (G6).

**The kernel pipe (as built, V1).** Node's `net` cannot set a pipe security descriptor, so the pipe
keeps Node's default DACL (owner, SYSTEM, Administrators full; Everyone and Anonymous read-only, so
they cannot send a request) and every connection runs a mutual HMAC handshake over a per-boot key in
`<OS_HOME>/kernel/rpc.key`; the server proves the key first, so a squatted pipe learns nothing. A
principal that cannot read the owner's profile (`dsh-hands`) cannot connect. Under the S4U boot task
the owner's interactive session cannot connect either (G1): tools the owner runs on the desktop are
read-only against `os.db`, and owner writes go through chat commands, the panel and the files the
kernel watches.

**Why a separate worker principal (D-28).** Confidentiality comes from `dsh-hands` being absent from
the protected profile DACL, so it cannot read `~/.dsh`, `~/.codex` or `os.db`, and from it holding no
credential: model calls go through the host-side model broker, which swaps a per-Ticket placeholder
for the real grant. A per-SID outbound-block firewall rule makes the kernel's loopback proxy the
only egress, and the proxy enforces the Mandate's allowlist. Runtime and daemon source sit under
protected DACLs in `C:\Program Files\daemon\runtime\`, so no second account can rewrite them. One
elevated install creates the account, firewall rule, protected folders and daemon (doc 10 §1).
Accepted residual: agentic workers can still exfiltrate through their worktree and DNS lookups
(doc 01 §5, doc 09 §6).

**Why boot start.** Channels recover after a reboot with nobody logged on. The S4U task reads the
plaintext credential store by ACL. Whether the full stack runs in the S4U environment is
`[unknown]` until Phase 0's boot test; the fallback is a stored-password task, which adds a secret
at rest (doc 09 §5). **Sleep is not solved:** the laptop is asleep about 41% of the time, and
nothing answers while the lid is closed (doc 14 Q18). Since 2026-11-10 a second install runs on an
always-on VPS; making one of the two the single brain is an owner decision (doc 17 §8, Q29).
`/status` reports measured P(awake) by hour,
and after wake the kernel replays the backlog in order with one catch-up line per missed routine.

Why a supervisor outside dsh: the Relay "self-harm" failure (an agent killed its own loop with
`pkill -9 bash`) and P9. Neither the supervisor nor the kernel is reachable from any agent tool.
The host has its own `DSH_HOME` so it never shares sessions, storage or Schedule with the owner's
own dsh (`~/.dsh`); both point credentials-local at the one credential store, so refreshes run
under its cross-process lock.

## 5. Main flows

### 5.1 Owner asks for something in Telegram (explicit, happy path)

1. The kernel's Telegram adapter long-polls, gets update `u123`, builds an Envelope.
2. Intake stores it (dedupe on `telegram:u123`), resolves the sender to Person `owner`, joins
   Thread `tg:chat42`, emits a Trigger and pushes it to the host with a durable claim.
3. Gate: sender on the allowed list, addressed the agent (DM) → `explicit`. No model involved.
4. The Desk session for `tg:chat42` (preset `os-desk`) receives the message with
   `source.kind: 'user'` (owner, D-12; gateway provenance in the origin index). If the last burst
   ended more than 30 min ago, a new session is created first, seeded by code with the Book view,
   card and pinned facts and the delivered tail.
5. The Desk sees real work, calls `ticket_create` with class `campaign`, scope and done criteria
   (each criterion quoted from the owner's words where possible), and replies with one
   acknowledgement (purpose `ack`) that shows those criteria. The kernel outbox stores, then sends.
6. Ticket gets an explicit Mandate (Policy v1, scope, sender `owner`). Relay creates the baton and
   starts leg 1.
7. Legs run. Nothing reaches the person: progress stays internal and the reply tool refuses it.
8. The checker passes the contract. The Ticket ends with a result report. The Desk posts one result
   message (purpose `result`), with the artifacts attached as files (never `127.0.0.1` links).
9. Capture sees "new multi-step workflow succeeded" and stages a candidate skill. Consolidate tests
   it tonight.

Attention spent: two messages.

### 5.2 Ambient event (inferred, observe mode)

A teammate in a group chat says "the deploy is broken again" without addressing the agent → Gate
`inferred` → batched to the Router → every enabled rule judged once, with quoted evidence → the
rule "ops incidents" matches, but its mode is `observe` → recorded as *would accept* → nothing
sent. The owner reviews would-accepts in the panel and flips the rule to `auto` once they look
right.

### 5.3 Follow-up on live work

An explicit message on a Thread with a live Ticket always goes to the Desk, which answers it. If it
concerns the Ticket, the Desk calls `book_note(entryId, text)`, which writes the Ticket's durable
inbox. The next leg's ritual `followup` carries every unseen note, and a running leg gets the note
by `inject`; it stays unseen until the leg's handoff acknowledges it. No new Eval and no new
authority: inbox text is data, and scope changes only through `scope-extend`. With two live Tickets,
the Desk names the entry or asks one question.

### 5.4 Crash mid-campaign

The host dies during leg 7. The kernel keeps running: intake and outbox continue, and explicit
messages get the kernel's restart ack. The leg's child speaks ACP over the host's bridge, so it
dies with the host (V24). The supervisor restarts the host, which reclaims unfinished Trigger
claims; the restarted relay ends leg 7 as `interrupted` (not a crash, no restart count) and starts
leg 8 fresh from the baton and the git history with the restart note: "check current state before
repeating any outside action". The outbox re-sends only items without a delivery receipt. Measured
live (E12): two forced host kills during a 10-task campaign, no task redone.

### 5.5 Nightly learning

At 03:00 local time, if the machine is idle and today's budget remains, Consolidate harvests
staged candidates, builds paired replays from finished Tickets, runs them headless with and
without each candidate, and admits the winners to the library (new sessions only). It writes a
three-line digest entry: admitted, rejected, rolled back.

### 5.6 A correction becomes a rule the same morning (proposed, doc 16 §5)

1. The owner sends `/wrong you said done without running the tests`. The kernel queues the
   conversation for Capture and replies "Noted" (no model).
2. The host's reflection reads the episode and proposes one short `work` rule. G1 checks that it
   rests on the owner's own words and repeats nothing from a web page, file or other person.
3. The kernel stores the rule and sends a card with its full text and Keep / Discard.
4. The owner presses Keep. The kernel writes the rule to the library on trial.
5. The next Ticket's leg starts with a brief that lists the rule; `leg_briefs` records that it was
   shown. If that Ticket is delivered, the rule has one good exposure; if the owner stops it or
   corrects its result, the rule gets a harm mark and may be suspended.

Model spend: one reflection request. Attention: two messages.

### 5.7 A watch fires (proposed, doc 17 §3)

1. At 07:00 the kernel clock runs the watch `daemon-suite`: the hands daemon's `exec` runs
   `pnpm check` in the site's folder. It exits 1.
2. `failAfter` is 1, so the watch goes `ok → failing`. The kernel opens an incident and puts one
   line in the owner's digest (the watch's severity).
3. The watch names `then: { routine: fix-red-suite }`. The kernel opens that routine's Ticket with a
   standing-order Mandate, the probe's output attached as quoted data, and `pnpm check` exiting 0
   added to the done criteria.
4. A worker fixes it on a copy; the checker's code run passes; the result is a branch.
5. The owner merges. The next run of the probe exits 0: the incident closes with one "recovered"
   line.

While the suite was green, the 07:00 run cost no model call and sent nothing.

## 6. State and storage

| State | Store | Writer | Notes |
|---|---|---|---|
| Conversation and work transcripts | dsh session log (`~/.dsh/sessions/**`) | dsh | Source of truth for what the model saw (P7) |
Every `os.db` group has one writer, the kernel. The "Requested by" column names the component whose
RPC causes the write.

| State | Store | Requested by | Notes |
|---|---|---|---|
| Envelopes, Triggers, Threads | `os.db` intake tables | Gateway (in the kernel) | Dedupe key = platform + event id |
| Outbox items and receipts | `os.db` outbox tables | Gateway (in the kernel) | FIFO per conversation; idempotency `answer:${triggerId}` |
| Persons, accounts, pairing | `os.db` identity tables | Gateway (in the kernel) | Allow and block lists |
| Policy revisions | `os.db` policy tables | Owner via panel or chat | Immutable revisions |
| Evals, Decisions, Tickets, Mandates, Assignments | `os.db` work tables | Router, Desk, Relay | Ticket stage derived from reports |
| Book entries, events, inbox | `os.db` Book tables (doc 08 §3) | Desk tools, Level 0/1 memory capture | Every commitment carries an exact quote |
| Batons | `os.db` baton tables (V23); the worktree in `C:\ProgramData\dsh-hands\tickets\<id>\work` (git) | Workers and checker propose by baton RPC; the kernel writes | `passes` settable by the checker path only (table trigger); the signed contract is frozen and hashed by trigger |
| Budgets and spend | `os.db` budget tables | Budget meter | Weekly-% per Ticket, per day, per role and tier |
| Memory | `os.db` memory tables with FTS5 indexes (doc 06 §4) | Memory provider | Origin and evidence on every item |
| Candidates, replays, library, lineage | `os.db` learner tables + `<OS_HOME>/library/` | Learner | Skills as `SKILL.md` + `meta.json` |
| Ledger | `os.db` ledger (append-only) | Everyone, through one API | Decisions, admissions, rollbacks |

`<OS_HOME>` defaults to `~/.daemon/os/`. `os.db` is one SQLite file opened with Node's built-in
`node:sqlite` in WAL mode, the same choice the superagent prototype made for the same kinds of
state (doc 08 §3 explains why dsh `storageDomain` is used only for small settings). The kernel opens
it read-write; the host opens it `readOnly`; worker processes open no handle.

## 7. Model routes

| Role | Default route | Why |
|---|---|---|
| Desk, Router | `openai-codex` / `gpt-6.1-terra` (owner, Q7), effort low–medium | Fast replies; routing needs little reasoning |
| Worker legs | `openai-codex` / `gpt-6.1-terra`, effort medium (Policy `tickets.workerEffort`) | Main work |
| `demanding` route | `openai-codex` / `gpt-6.1-sol` | Work the owner or a rule marks demanding |
| Checker | **Same** `openai-codex` route (owner, Q2), effort high | Independence comes from a fresh context, a skeptical persona and code-checked thresholds (doc 05 §6), not a different model |
| Capture reflection, Consolidate replays | Worker route, own daily budget | Replays must match live conditions |
| Memory deriver, ask, dream | **Inherited** from the Desk session's current selection (subagent with no `agentOptions`), else the deployment default | Owner, Q1: memory uses the model selector's choice, no extra provider |

Routes are dsh model selections per Session (`agentOptions` at create, as in
`createWebhookSession`), so switching a route is configuration, not code. Today every role uses
one provider. That is simple, but it means one subscription's rate limits are shared by all roles
and by the owner's own Codex CLI, which has already reached 100% of a 5-hour window on its own. The
budget meter tracks usage per role in weekly-% (doc 05 §10).

**The model choice sets the cost.** The provider's published credit table prices models differently
per million tokens (uncached / cached / output): Astra 250 / 25 / 1,250, 6.1 Sol 50 / 2.5 / 250,
6.1 Terra 25 / 1.25 / 125. Measured on the owner's logs, a token on Astra costs about 5× the quota
of one on Sol; reasoning effort does not change the per-token price. Agentic coding uses about
6.6–8.2M input tokens per active 30 minutes; the debate's estimate for a 6-hour campaign is about
35% of a week (`../debate/rounds/R03-4-rulings.md` §1.5).
Choosing the default model is an owner decision (doc 14 Q7, answered 2026-11-07): Terra is the
default, Sol the `demanding` route, every role's route is a Policy setting, there are no budget caps
by default (every cap is optional, `null` = none), and no ChatGPT credits are bought.

## 8. What is deliberately left out of v1

- Parallel crews (Planner/Worker/Judge, git-lock claims). The relay runs one leg per Ticket and caps
  concurrent Tickets. dsh's `agent-team` task board is the planned path (doc 05 §9).
- Evolve beyond prompt and skill text. No weight updates; no self-written harness code.
- Voice and images in chat beyond pass-through attachments.
- Group-chat auto mode for anything with outside side effects.

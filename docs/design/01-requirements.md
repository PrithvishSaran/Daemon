# 01 · Requirements

What daemon must do, what it must not do, and the constraints it is designed under. Every later
document traces back to an ID here (`R-*`, `N-*`, `C-*`).

## 1. Problem statement

DeepSeek Harness (`dsh`, `C:\deepseek\deepseek-harness`, v0.2.2-rc.1, commit `fcc0ad4`) is a strong
coding agent you sit in front of: a Web UI, a session per conversation, a human driving every
turn. The goal is to turn it into an **agent operating system**. It should run continuously, take
work from the places people already talk (chat apps, email, GitHub), finish long jobs without
supervision, remember the people it works for, and get better over time, all while taking as
little of a person's attention as possible.

The three research designs in `../prior/` each solve one third of this:

| Prior design | Solves | Missing on its own |
|---|---|---|
| Superagent attention architecture (`02-…html`) | Who may start work; how little to bother people; authority you can trace | No learning, no long-run engine, no memory |
| Relay architecture (`03-…spec.md`) | Hours-to-weeks work through short fresh sessions, checker, watchdog | No intake discipline, no learning gate |
| Ratchet Loop (`01-…spec.md`) | Self-improvement that cannot silently make things worse | Needs a running agent and real outcomes to learn from |

daemon combines them on top of dsh, adds Hermes-style messaging gateways, and adds a Honcho-style
memory that runs on dsh's own model selection.

**The product in one sentence (owner, 2026-11-10):** a self-improving personal AI assistant that is
an IT department for one developer. Two things follow from that sentence that the three prior
designs do not give. It must improve **within days**, from the little evidence one person produces
(R-S5 to R-S8, doc 16). And it must **watch and maintain** the developer's machines and
repositories, not only wait to be asked (R-I1 to R-I6, doc 17).

## 2. Goals (functional requirements)

### Gateways (Hermes style)
- **R-G1** Reach the agent from Telegram and Discord first (both required by the owner), then
  Slack, email and GitHub, plus the existing dsh Web UI. One agent, many front doors.
- **R-G2** One identity per *person* across platforms (a person's Telegram and GitHub accounts
  resolve to the same Person), with an explicit pairing step for each new account.
- **R-G3** Each chat or thread gets a conversational session that keeps context across messages,
  with `/new`-style reset, as in Hermes.
- **R-G4** Approvals and questions from the agent appear in the chat as buttons or replies, and
  the answer flows back into dsh's approval and question seams.
- **R-G5** Every outbound message is stored before it is sent, kept in order per conversation, and
  delivered at least once; a possible duplicate after a crash is labelled, never silent (D-19).
- **R-G6** Inbound events are recorded durably and de-duplicated before anything acts on them.

### Attention
- **R-A1** A deterministic, table-driven gate decides whether a message may start work. No model
  and no message text are involved at that layer.
- **R-A2** Work nobody explicitly asked for defaults to *observe* mode: judged and recorded, not
  acted on.
- **R-A3** Outbound chat messages have a declared purpose (acknowledgement, answer, result,
  question) and a word cap; progress chatter is refused by code.
- **R-A4** Every unit of work carries an immutable Mandate recording why it is allowed.
- **R-A5** Non-urgent results can be batched into a digest; quiet hours are respected.

### Long-running work (Relay)
- **R-L1** Tickets that need more than one session run as a relay of fresh sessions that share
  durable files (spec, task ledger, progress log, git).
- **R-L2** The system survives a crash or reboot mid-task and resumes from the last checkpoint
  without repeating outside actions blindly.
- **R-L3** A separate checker, not the worker, decides when a task counts as done.
- **R-L4** A watchdog notices stalled legs, restarts them and escalates after repeated failures.
- **R-L5** Every Ticket and the whole system have time, token and money budgets; hitting one
  pauses work *and says so*.
- **R-L6** Scheduled routines (standing orders) run on cron-like timing and deliver results to a
  chosen conversation.

### Memory
- **R-M1** The agent builds and uses a model of each Person it works with: preferences, context,
  ongoing projects, communication style.
- **R-M2** Memory needs no separate LLM provider. A minimal level works with no model calls at all;
  a reasoning level (Honcho-style derivation, consolidation and question answering) runs as dsh
  subagents on the model selected in dsh's model selector. Providers sit behind a swappable seam,
  so Honcho itself can be added later.
- **R-M3** Every memory item can be traced to its origin (which person, which message, which
  platform), and memory derived from untrusted sources never becomes an instruction.

### Self-improvement (Ratchet)
- **R-S1** The agent proposes lessons (skill edits, memory facts, prompt tweaks) from its own
  experience.
- **R-S2** A lesson becomes live only after paired replays show it helps and nothing in its scope
  gets worse; explicit user statements are the one exception.
- **R-S3** Every admitted change is in a ledger with lineage, and can be rolled back together with
  everything built on it.
- **R-S4** Learning and retention are tracked separately; a drift monitor flags regressions.
- **R-S5** *(proposed)* A correction from the owner can become a live rule the same day: the owner
  sees the exact text, approves it with one press, and it applies from the next session.
- **R-S6** *(proposed)* What code can measure about a machine or a repository (tools, commands,
  sandbox limits) is measured once, kept current, and told to every fresh session, with no model
  call. No session has to rediscover it.
- **R-S7** *(proposed)* Everything the short loop admits is reversible by one command, expires when
  unused, and is switched off by code when live work it was shown to goes wrong.
- **R-S8** *(proposed)* Improvement is visible weekly as numbers computed from stored records, shown
  with their counts.

### Services (the IT department)
- **R-I1** *(proposed)* Work, facts, rules and watches are scoped to **sites**: the machine, and
  each repository the owner attaches or adopts.
- **R-I2** *(proposed)* The owner can have things **watched** by code on a schedule. A watch costs
  no model call while its state does not change.
- **R-I3** *(proposed)* A failure is one **incident**: opened once, closed by the same probe that
  opened it, never one message per check.
- **R-I4** *(proposed)* Routines, watches and sites can be asked for in chat; each exists only
  after the owner approves its exact file.
- **R-I5** *(proposed)* A weekly report says what was done, what broke and for how long, what was
  learned and what it cost.
- **R-I6** *(proposed)* daemon watches and backs up itself with the same mechanisms it offers the
  owner.

### Operations
- **R-O1** Runs unattended on the user's Windows 11 machine as a background service and restarts
  itself after a crash or reboot, including a reboot with nobody logged on (boot-start, D-31).
  While the laptop sleeps nothing answers; the system says so honestly (doc 10 §2).
- **R-O2** A panel answers three questions: does anything need me, is the system healthy, what
  happened to this one item.
- **R-O3** One command or chat message stops everything (kill switch).

## 3. Non-goals

- **N-1** No fork of dsh. daemon is an out-of-tree bundle; upstream changes are optional
  proposals, never prerequisites (see `11-dsh-integration-map.md` §6).
- **N-2** No autonomous self-modification of code or weights in the first releases. The Evolve
  loop is designed but scheduled last, and code changes always go through a human-reviewed PR.
  Self-work (doc 16 §7) keeps this: it is a campaign the owner starts with one press, on a copy,
  ending in a branch nobody merges but the owner.
- **N-3** No multi-tenant SaaS. One owner (plus invited collaborators) per installation.
- **N-4** Not a replacement for the dsh Web UI. The Web UI stays the place for hands-on coding;
  daemon adds the always-on layer.
- **N-5** No bypassing platform terms (no user-account automation on WhatsApp or Telegram; bots
  only).

## 4. Constraints

| ID | Constraint | Source |
|---|---|---|
| C-1 | Must run on dsh v0.2.2-rc.1 APIs as they exist today; dsh warns of breaking changes, so the bundle pins a dsh version | `README.md` "Developer preview" |
| C-2 | Windows 11 Home host; Node ≥ 24.9 (portable Node 24.22.2 at `C:\deepseek\.tools\node24`); no gcc, ninja or go on PATH | Environment |
| C-3 | Primary model route is the user's ChatGPT/Codex OAuth grant through `dsh-llm-pi-ai` (`openai-codex`, currently `gpt-6.1-sol`) | `~/.dsh/profiles/web/cordis.patch.yml` |
| C-4 | Sharing the Codex refresh token with Codex CLI can cause rotation conflicts | auto-memory note |
| C-5 | dsh's same-world sandbox shares the host kernel; on Windows it restricts writes (ACL) but does not isolate network | `docs/subsystems/sandbox.md`, `packages/sandbox/sandbox-windows-acl` |
| C-6 | "Model-visible means logged": every model input must be reconstructable from the session log | `docs/architecture.md` §Session log |
| C-7 | No separate LLM provider for memory (owner, Q1). Hosted Honcho would need its own LLM and embedding keys plus Docker or Postgres with pgvector, so it is optional only. The Codex route has no embedding model, so built-in recall is lexical (FTS5) | Owner answer; Honcho README (`15-sources.md`) |
| C-8 | Telegram and Discord both work without a public URL (Telegram long polling, Discord Gateway WebSocket), which suits a home machine | Hermes Telegram and Discord guides |
| C-9 | The checker uses the same Codex route as workers (owner, Q2); its independence must come from context, prompt and code checks, not from a different model | Owner answer |
| C-10 | No Docker on this machine; WSL is present with no Linux distro installed | Checked 5 Nov 2026 |
| C-11 | One ChatGPT Plus allowance is shared by every daemon role **and** the owner's own Codex CLI, which already reaches 100% of a 5-hour window on its own. The allowance is metered per model from the published credit table (Astra ≈ 5× Sol per token); the weekly window is 0.156 of the 5-hour window. A second account to raise the limit is excluded by the provider's Terms of Use | Owner's Codex logs; provider pricing page and Terms of Use (`../debate/rounds/R03-*`) |
| C-12 | The host is a laptop: battery present, sleep and hibernate available, measured asleep about 41% of the time | `../debate/rounds/R00-skeptic-baseline.md`, `../debate/scripts/sleep.json` |
| C-13 | Since 2026-11-10 a second install runs on the owner's always-on Linux VPS (Ubuntu 24.04), with its own `os.db` and a copy of the Codex credential record. It shares nothing with the laptop's install, and the worker principal (D-28) and the hands daemon's `exec` exist for Windows only (doc 17 §8) | Deployment of 2026-11-10; `hands-daemon/src/exec.ts` |
| C-14 | One developer produces little evidence: on 2026-11-08 the live install had three replay sources, and its first owner correction was rejected by replays that could not have judged it (doc 16 §1) | `PROGRESS.md` E16 |

## 5. Quality attributes, as targets

| Attribute | Target for v1 |
|---|---|
| Attention | ≤ 2 messages per explicit request on the happy path (ack + result); 0 for observed work |
| Durability | No accepted inbound message or queued outbound message lost on `kill -9` of the host; the kernel keeps intake and outbox running while the host restarts |
| Recovery | Intake and outbox: ≤ 10 s (kernel, independent of the host). A killed relay leg resumes within 2 minutes of host restart. After a reboot without logon: a Telegram answer within 3 minutes of boot |
| Latency | Acknowledgement in a chat within 10 s of an explicit request (model latency included) |
| Cost control | No Ticket can exceed its budget, in weekly-% of the allowance, by more than one model step |
| Safety | Zero stored instructions originating from non-owner text (test suite in `09-security-and-trust.md`). Workers cannot read credentials or `os.db` and cannot write the baton (D-28, D-29). **Accepted residual:** agentic workers can still exfiltrate data from their own worktree through DNS lookups and allowlisted fetches; the egress firewall closes direct connections only |
| Learning | Every admitted lesson has ≥ 1 paired replay with positive gain and 0 in-scope regressions |
| Learning, short loop *(proposed)* | From an owner correction to a live rule: one reflection request and the owner's press, under 5 minutes. No model-written text is live without the owner's press on its exact wording. A fresh leg's brief costs no model call |
| Watching *(proposed)* | A healthy watch costs zero weekly-%. One failure produces one incident, one message and at most one Ticket |

## 6. Assumptions to confirm

1. The owner is the only fully trusted Person at launch; collaborators are added by pairing.
2. ~~Honcho hosting~~ Resolved (Q1): built-in memory on the selected model; Honcho optional.
3. ~~Second model route for the checker~~ Resolved (Q2): same Codex route, with the mitigations in
   doc 05 §6.
4. ~~The machine is on most of the day~~ Measured (C-12): asleep about 41% of the time. Campaigns
   and routines tolerate sleep and resume on wake with catch-up lines; chat while asleep needs a
   second host (Q18). An always-on VPS now runs a second install (C-13); which machine becomes
   the one brain is Q29 (doc 17 §8).
